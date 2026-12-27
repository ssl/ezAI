import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { CatalogModel, HfKind, HfSort, ModelCatalogResult, ModelPullProgress } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import type { App, Module } from '../core/app.ts';
import { ProtoErr } from '../core/app.ts';
import { findOnPath, searchPath } from '../lib/bin-path.ts';
import { CLAUDE_MODELS } from '../lib/claude-models.ts';
import { errText } from '../lib/errors.ts';
import { hubName, pullFromHub } from '../lib/hf-pull.ts';
import { repoBuilds, searchHub } from '../lib/huggingface.ts';
import { CATALOG_CHECKED, MODEL_CATALOG } from '../lib/model-catalog-data.ts';
import { isLoopbackHost } from '../lib/model-server.ts';
import { fitOf, picksFor, refreshCatalog } from '../lib/model-store.ts';

const name = S.str({ minLength: 1, maxLength: 200 });

const findBin = (name: string): string | null => findOnPath(name, searchPath());

type Step = { cmd: string; args: string[]; detach?: boolean };
/** How an already installed Ollama gets started: its Homebrew service, the Mac app, or `ollama serve`. */
export type StartVia = 'brew-service' | 'mac-app' | 'serve';
/** Starting is the normal case; installing through Homebrew only happens when Ollama is not on the machine at all. */
export function setupSteps(o: { brew: string | null; ollama: string | null; via: StartVia }): Step[] {
  const { brew, ollama, via } = o;
  if (!ollama)
    return brew
      ? [
          { cmd: brew, args: ['install', 'ollama'] },
          { cmd: brew, args: ['services', 'start', 'ollama'] },
        ]
      : [];
  if (via === 'brew-service' && brew) return [{ cmd: brew, args: ['services', 'start', 'ollama'] }];
  if (via === 'mac-app') return [{ cmd: 'open', args: ['-a', 'Ollama'] }];
  return [{ cmd: ollama, args: ['serve'], detach: true }];
}

export const modelsModule: Module = {
  name: 'models',
  init(app: App) {
    const ollama = () => app.service('profiles').ollama();
    const pulls = new Map<string, AbortController>();
    app.onStop(() => {
      for (const ctl of pulls.values()) ctl.abort();
    });
    const emit = (data: ModelPullProgress) => app.emit('models.pull', data, 'models');

    app.op('models.list', { scope: 'models', handler: () => ollama().list() });
    app.op('models.ps', { scope: 'models', handler: () => ollama().ps() });
    let setting = false;
    app.op('models.ollamaStatus', {
      scope: 'models',
      handler: async () => {
        const installed = findBin('ollama') !== null;
        const brew = findBin('brew') !== null;
        let running = false;
        try {
          await ollama().list();
          running = true;
        } catch {
          /* not reachable */
        }
        return { installed, brew, running, setting };
      },
    });
    const run = (cmd: string, args: string[], detach: boolean, send: (l: string) => void) =>
      new Promise<number>((res, rej) => {
        const c = spawn(cmd, args, {
          detached: detach,
          env: { ...process.env, PATH: searchPath(), HOMEBREW_NO_AUTO_UPDATE: '1', NONINTERACTIVE: '1' },
          stdio: detach ? 'ignore' : ['ignore', 'pipe', 'pipe'],
        });
        const feed = (b: Buffer) => {
          for (const l of String(b).split(/\r?\n/)) if (l.trim()) send(l.trim().slice(0, 300));
        };
        c.stdout?.on('data', feed);
        c.stderr?.on('data', feed);
        c.on('error', rej);
        if (detach) {
          c.unref();
          res(0);
        } else c.on('close', (code) => res(code ?? 1));
      });
    app.op('models.ollamaSetup', {
      // installs software on this computer (brew install)
      scope: 'admin',
      audit: () => 'ollama start',
      handler: async () => {
        if (setting) throw new ProtoErr('conflict', 'setup already running');
        const brew = findBin('brew'),
          bin = findBin('ollama');
        if (!bin && !brew) throw new ProtoErr('unavailable', 'Ollama is not installed and Homebrew is not available');
        setting = true;
        const send = (line: string, done = false, error?: string) =>
          app.emit('models.setup', { line, done, ...(error ? { error } : {}) }, 'models');
        let via: StartVia = 'serve';
        if (bin && brew && (await run(brew, ['list', '--formula', 'ollama'], false, () => {}).catch(() => 1)) === 0) via = 'brew-service';
        else if (bin && process.platform === 'darwin' && existsSync('/Applications/Ollama.app')) via = 'mac-app';
        void (async () => {
          try {
            for (const st of setupSteps({ brew, ollama: bin, via })) {
              send(`$ ${st.cmd.split('/').pop()} ${st.args.join(' ')}`);
              const code = await run(st.cmd, st.args, !!st.detach, send);
              if (code !== 0) throw new Error(`${st.cmd.split('/').pop()} stopped with code ${code}`);
            }
            // the server needs a moment before it answers
            let up = false;
            for (let i = 0; i < 30 && !up; i++) {
              try {
                await ollama().list();
                up = true;
              } catch {
                await new Promise((r) => setTimeout(r, 500));
              }
            }
            send('', true, up ? undefined : 'Ollama did not answer after starting');
          } catch (e) {
            send('', true, errText(e));
          } finally {
            setting = false;
          }
        })();
        return {};
      },
    });

    app.op('models.hardware', { scope: 'models', handler: () => app.engines.hardware() });

    // the registry's answer counts for a day; without one the bundled list is used and asked again after 15 minutes
    let catalog: { at: number; models: CatalogModel[]; live: boolean } | null = null;
    let refreshing: Promise<void> | null = null;
    const stop = new AbortController();
    app.onStop(() => stop.abort());
    const refresh = () =>
      (refreshing ??= refreshCatalog(app.engines.modelRegistry, MODEL_CATALOG, stop.signal)
        .then((r) => {
          catalog = { at: Date.now(), ...r };
        })
        .finally(() => {
          refreshing = null;
        }));
    app.op('models.catalog', {
      scope: 'models',
      handler: async (): Promise<ModelCatalogResult> => {
        const stale = !catalog || Date.now() - catalog.at > (catalog.live ? 86_400_000 : 900_000);
        // a slow registry does not hold the page up: what is not back in 6 seconds comes from the bundled list this time
        if (stale) await Promise.race([refresh(), new Promise((r) => setTimeout(r, 6000).unref())]);
        const hardware = await app.engines.hardware();
        const local = isLoopbackHost(new URL(app.config.ollamaUrl).hostname);
        const models = (catalog?.models ?? MODEL_CATALOG).map((m) => ({ ...m, fit: local ? fitOf(m, hardware) : ('unknown' as const) }));
        return {
          models,
          picks: picksFor(models),
          hardware,
          local,
          source: catalog?.live ? 'live' : 'bundled',
          checked: catalog?.live ? new Date(catalog.at).toISOString() : CATALOG_CHECKED,
        };
      },
    });

    const hfHub = { url: app.engines.images.hub, families: app.engines.images.families };
    const kind = S.str({ enum: ['text', 'image'] satisfies HfKind[] });
    app.op('models.hfSearch', {
      scope: 'models',
      params: S.obj({
        kind,
        q: S.optStr({ maxLength: 200 }),
        sort: S.optStr({ enum: ['trending', 'downloads', 'new'] satisfies HfSort[] }),
      }),
      handler: (p: { kind: HfKind; q?: string; sort?: HfSort }) =>
        searchHub(hfHub, { kind: p.kind, q: p.q ?? '', sort: p.sort ?? 'trending' }),
    });
    app.op('models.hfBuilds', {
      scope: 'models',
      params: S.obj({ kind, repo: S.str({ minLength: 3, maxLength: 200 }) }),
      handler: async (p: { kind: HfKind; repo: string }) => {
        const here = p.kind === 'image' || isLoopbackHost(new URL(app.config.ollamaUrl).hostname);
        return repoBuilds(hfHub, { ...p, hardware: here ? await app.engines.hardware() : null });
      },
    });

    app.op('models.claude', { scope: 'models', handler: () => CLAUDE_MODELS });

    app.op('models.pull', {
      scope: 'models',
      params: S.obj({ name }),
      audit: (p: { name: string }) => `pull ${p.name}`,
      handler: ({ name: n }: { name: string }) => {
        if (pulls.has(n)) throw new ProtoErr('conflict', `already pulling ${n}`);
        const ctl = new AbortController();
        pulls.set(n, ctl);
        void (async () => {
          let last = 0;
          try {
            emit({ name: n, status: 'starting', done: false });
            const steps = hubName(n) ? pullFromHub(ollama(), app.engines.images.hub, n, ctl.signal) : ollama().pull(n, ctl.signal);
            for await (const c of steps) {
              const t = Date.now();
              if (c.status === 'success' || t - last >= 200) {
                last = t;
                emit({ name: n, status: c.status, completed: c.completed, total: c.total, done: false });
              }
            }
            emit({ name: n, status: 'success', done: true });
          } catch (e) {
            emit({ name: n, status: 'error', done: true, error: errText(e) });
          } finally {
            pulls.delete(n);
          }
        })();
        return {};
      },
    });

    app.op('models.delete', {
      scope: 'models',
      params: S.obj({ name }),
      audit: (p: { name: string }) => `delete ${p.name}`,
      handler: async ({ name: n }: { name: string }) => {
        await ollama().delete(n);
        return {};
      },
    });

    app.op('models.unload', {
      scope: 'models',
      params: S.obj({ name }),
      audit: (p: { name: string }) => `unload ${p.name}`,
      handler: async ({ name: n }: { name: string }) => {
        await ollama().unload(n);
        return {};
      },
    });
  },
};
