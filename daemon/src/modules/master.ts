// Master: every session at a glance (./master/overview.ts) and a dispatcher that acts on what the user says. The model
// plans (./master/planner.ts); this module decides what is meant for it, carries the plan out through the sessions
// service, asks before an approval that looks risky, and keeps a log of what it heard and did.
import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type {
  EventPayloads,
  MasterAction,
  MasterConfirm,
  MasterEntry,
  MasterSession,
  MasterSettings,
  MasterStatus,
  MasterView,
  ProfileType,
  SessionKind,
} from '../../../protocol/index.ts';
import { MASTER_VIEWS } from '../../../protocol/index.ts';
import { S } from '../../../protocol/schema.ts';
import { type App, type Client, type Module, ProtoErr } from '../core/app.ts';
import { resolvedRoots } from '../core/config.ts';
import { migrate, row, rows } from '../core/db.ts';
import { errText } from '../lib/errors.ts';
import { isRecord } from '../lib/guards.ts';
import { chatEngineOf } from '../lib/providers.ts';
import { oneOffDeadline } from '../sessions/runtime.ts';
import { createOverview } from './master/overview.ts';
import {
  addressed,
  gist,
  oneLine,
  PLAN_LIMITS,
  type Plan,
  type PlanAction,
  type PromptSession,
  parsePlan,
  plannerPrompt,
  reportPrompt,
  risky,
  yesNo,
} from './master/planner.ts';
import type { ProfilesService } from './profiles.ts';
import { transcriptText } from './sessions/session-tools.ts';
import type { SessionsService } from './sessions.ts';

export const MASTER_LIMITS = {
  text: 2000,
  /** What the master is told a minute, spoken or typed. */
  perMinute: 60,
  /** The entries `master.status` answers with, and the entries kept. */
  entries: 100,
  kept: 500,
  /** How long a question of the master waits for its yes or no. */
  confirmMs: 30_000,
  /** One answer of the model; more means it hangs. */
  thinkMs: 60_000,
  /** The process kept for a Claude account starts over after this many answers, so its conversation stays short. */
  warmTurns: 20,
  warmIdleMs: 10 * 60_000,
  /** The end of a session the model reads for a report. */
  reportChars: 6000,
  /** With the feed on, one session gets a line at most this often. */
  feedMs: 2000,
} as const;

const CONFIRMS: readonly MasterConfirm[] = ['risky', 'always', 'never'];
const DEFAULT_SETTINGS: MasterSettings = {
  profileId: null,
  model: null,
  wake: false,
  wakeWord: 'master',
  followSec: 60,
  pauseMs: 800,
  speak: true,
  report: true,
  feed: false,
  confirm: 'risky',
  view: 'lanes',
};
const AUTO_ORDER: readonly ProfileType[] = ['claude', 'api', 'chatgpt', 'google', 'ollama'];
const WAKE_WORD = /^[\p{L}\p{N}]{2,30}$/u;
const FOLLOW = { min: 0, max: 120 } as const;
const PAUSE = { min: 300, max: 5000 } as const;

interface Account {
  profileId: string;
  model: string;
  kind: SessionKind;
}

/** The names the model gets for the sessions: `s1` and up, what waits for an answer first, then the newest. */
export function handles(list: MasterSession[]): Map<string, MasterSession> {
  const order = [...list].sort(
    (a, b) => Number(b.status === 'waiting_approval') - Number(a.status === 'waiting_approval') || b.updatedAt.localeCompare(a.updatedAt),
  );
  return new Map(order.slice(0, PLAN_LIMITS.sessions).map((s, i) => [`s${i + 1}`, s]));
}

export const masterModule: Module = {
  name: 'master',
  init(app: App) {
    const sessions = app.services.sessions;
    const profiles = app.services.profiles;
    // a daemon started with a few modules only (tests) has nothing to oversee
    if (sessions && profiles) setup(app, sessions, profiles);
  },
};

function setup(app: App, sessions: SessionsService, profiles: ProfilesService): void {
  migrate(app.db, [{ name: 'master_001', sql: 'CREATE TABLE master_log (id TEXT PRIMARY KEY, at TEXT NOT NULL, entry TEXT NOT NULL)' }]);

  const readSettings = (): MasterSettings => {
    const found = row<{ value: string }>(app.db, "SELECT value FROM kv WHERE key = 'master'");
    const s = { ...DEFAULT_SETTINGS };
    let stored: unknown = null;
    try {
      stored = found ? JSON.parse(found.value) : null;
    } catch {}
    if (!isRecord(stored)) return s;
    if (typeof stored.profileId === 'string') s.profileId = stored.profileId;
    if (typeof stored.model === 'string' && stored.model) s.model = stored.model;
    if (typeof stored.wake === 'boolean') s.wake = stored.wake;
    if (typeof stored.wakeWord === 'string' && WAKE_WORD.test(stored.wakeWord)) s.wakeWord = stored.wakeWord;
    if (typeof stored.followSec === 'number' && stored.followSec >= FOLLOW.min && stored.followSec <= FOLLOW.max)
      s.followSec = stored.followSec;
    if (typeof stored.pauseMs === 'number' && stored.pauseMs >= PAUSE.min && stored.pauseMs <= PAUSE.max) s.pauseMs = stored.pauseMs;
    if (typeof stored.speak === 'boolean') s.speak = stored.speak;
    if (typeof stored.report === 'boolean') s.report = stored.report;
    if (typeof stored.feed === 'boolean') s.feed = stored.feed;
    if (CONFIRMS.includes(stored.confirm as MasterConfirm)) s.confirm = stored.confirm as MasterConfirm;
    if (MASTER_VIEWS.includes(stored.view as MasterView)) s.view = stored.view as MasterView;
    return s;
  };

  /** The account and model the master thinks with: the chosen ones, else the first account with a model, a fast one where ezAI knows it. */
  const account = (): Account | null => {
    const s = readSettings();
    // of its own accord: an account that answers fast and is likely signed in, a local model last
    const order = [...profiles.list()].sort((x, y) => AUTO_ORDER.indexOf(x.type) - AUTO_ORDER.indexOf(y.type));
    for (const p of order) {
      if (s.profileId && p.id !== s.profileId) continue;
      const kind: SessionKind = chatEngineOf(p) ? 'chat' : 'code';
      const model = (s.profileId && s.model) || (p.type === 'claude' ? 'haiku' : profiles.defaultModel(p.id, kind));
      if (model) return { profileId: p.id, model, kind };
    }
    return null;
  };
  const shownAccount = () => {
    const a = account();
    return a ? { profileId: a.profileId, model: a.model } : null;
  };

  /** Called for every change of a session; set below, once the log and the model are there. */
  let followUp: (s: MasterSession) => void = () => {};
  const overview = createOverview(app, sessions, (session) => {
    app.emit('master.session', { session }, 'admin');
    followUp(session);
  });
  app.onStop(() => overview.stop());

  // the log
  /** Entries still at work; what the table holds of an earlier daemon in that state never finished. */
  const open = new Set<string>();
  /** Set when the daemon stops: a plan that comes back after that finds the database closed. */
  let stopped = false;
  app.onStop(() => {
    stopped = true;
  });
  const save = (e: MasterEntry) => {
    if (stopped) return;
    app.db
      .prepare('INSERT INTO master_log (id, at, entry) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET entry = excluded.entry')
      .run(e.id, e.at, JSON.stringify(e));
    app.db
      .prepare('DELETE FROM master_log WHERE id NOT IN (SELECT id FROM master_log ORDER BY at DESC, id DESC LIMIT ?)')
      .run(MASTER_LIMITS.kept);
  };
  const entries = (limit: number): MasterEntry[] =>
    rows<{ entry: string }>(app.db, 'SELECT entry FROM master_log ORDER BY at DESC, id DESC LIMIT ?', limit)
      .reverse()
      .flatMap((r) => {
        try {
          const e = JSON.parse(r.entry) as MasterEntry;
          return [!open.has(e.id) && (e.state === 'working' || e.state === 'confirm') ? { ...e, state: 'failed' as const } : e];
        } catch {
          return [];
        }
      });
  const publish = (e: MasterEntry) => {
    save(e);
    app.emit('master.entry', { entry: e }, 'admin');
  };

  // the model
  let warm: (Account & { sid: string; sdkSessionId: string | null; turns: number; idle: NodeJS.Timeout | null }) | null = null;
  const cool = () => {
    if (!warm) return;
    if (warm.idle) clearTimeout(warm.idle);
    sessions.closeOneOff(warm);
    warm = null;
  };
  app.onStop(cool);

  /** One answer of the model. `fresh`: in a conversation of its own, for text the planner must not keep (what a session wrote). */
  async function think(prompt: string, fresh = false): Promise<string> {
    const a = account();
    if (!a) throw new ProtoErr('unavailable', 'no account can run the master: add one, or pick one for it');
    // a Claude account keeps its process between answers, which saves the seconds a new one takes to start
    const keeps = !fresh && a.kind === 'chat' && chatEngineOf(profiles.get(a.profileId)) === 'claude-sdk';
    const stale = warm && (warm.profileId !== a.profileId || warm.model !== a.model || warm.turns >= MASTER_LIMITS.warmTurns);
    if (!fresh && (stale || !keeps)) cool();
    if (keeps && !warm) warm = { ...a, sid: `master-${app.newId()}`, sdkSessionId: null, turns: 0, idle: null };
    const kept = keeps ? warm : null;
    const signal = oneOffDeadline(MASTER_LIMITS.thinkMs);
    try {
      const r = await sessions.oneOff({
        sid: kept?.sid ?? `master-${app.newId()}`,
        kind: a.kind,
        profileId: a.profileId,
        model: a.model,
        prompt,
        signal,
        ...(kept ? { warm: { sdkSessionId: kept.sdkSessionId } } : {}),
      });
      if (r.limit !== null) throw new ProtoErr('limit_reached', r.limit);
      if (signal.aborted) throw new ProtoErr('unavailable', 'the master did not answer in time');
      if (kept && warm === kept) {
        kept.sdkSessionId = r.sdkSessionId;
        kept.turns++;
        if (kept.idle) clearTimeout(kept.idle);
        kept.idle = setTimeout(cool, MASTER_LIMITS.warmIdleMs);
        kept.idle.unref();
      }
      return r.text;
    } catch (e) {
      // a process that failed is not asked again
      if (kept && warm === kept) cool();
      throw e;
    }
  }

  /** The folders a new session can start in: where sessions ran, then the folders inside the allowed roots. */
  const folders = (): string[] => {
    const out = new Set<string>();
    for (const s of [...sessions.list()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) if (s.cwd) out.add(s.cwd);
    for (const root of resolvedRoots(app.config)) {
      try {
        for (const d of readdirSync(root, { withFileTypes: true }))
          if (d.isDirectory() && !d.name.startsWith('.')) out.add(join(root, d.name));
      } catch {
        /* a root that is gone */
      }
    }
    return [...out].slice(0, PLAN_LIMITS.folders);
  };
  const label = (profileId: string) => profiles.list().find((p) => p.id === profileId)?.label ?? profileId;

  // questions that wait for a yes or no
  const asking = new Map<string, (ok: boolean) => void>();
  const ask = (id: string): Promise<boolean> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => answer(id, false), MASTER_LIMITS.confirmMs);
      timer.unref();
      asking.set(id, (ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
    });
  const answer = (id: string, ok: boolean): boolean => {
    const fn = asking.get(id);
    if (!fn) return false;
    asking.delete(id);
    fn(ok);
    return true;
  };
  app.onStop(() => {
    for (const id of [...asking.keys()]) answer(id, false);
  });

  /** When the master was last spoken to: for `followSec` after it no wake word is needed, the conversation goes on. */
  let spokenAt = 0;
  const follow = () => {
    spokenAt = Date.now();
  };

  /** One thing at a time: a plan, or a report of what a session answered. */
  let chain: Promise<void> = Promise.resolve();
  // what a session does with what the master sent it: told when it waits for approval, and what it answered when its turn ends
  const watched = new Map<string, { message: string; asked: Set<string> }>();
  const watch = (sid: string, message: string) => {
    if (readSettings().report) watched.set(sid, { message, asked: new Set() });
  };
  /** A line the master adds of its own accord. */
  const own = (action: MasterAction, state: MasterEntry['state'] = 'done'): MasterEntry => ({
    id: app.newId(),
    at: new Date().toISOString(),
    heard: '',
    state,
    actions: [action],
    say: '',
  });
  followUp = (s) => {
    const w = watched.get(s.id);
    if (!w || stopped) return;
    if (s.status === 'waiting_approval') {
      const fresh = s.approvals.filter((p) => !w.asked.has(p.aid));
      if (!fresh.length) return;
      for (const p of fresh) w.asked.add(p.aid);
      publish(
        own({
          do: 'waits',
          sid: s.id,
          session: s.title,
          detail: fresh.map((p) => oneLine(`${p.tool} ${p.detail}`, 200)).join('; '),
          state: 'done',
        }),
      );
      follow();
      return;
    }
    if (s.status === 'running') return;
    watched.delete(s.id);
    // with the feed on, what the session said has come by already
    if (readSettings().feed) return;
    const entry = own({ do: 'report', sid: s.id, session: s.title, state: 'done' }, 'working');
    open.add(entry.id);
    publish(entry);
    chain = chain
      .then(async () => {
        try {
          const text = transcriptText(sessions.get(s.id, { limit: 12 }).messages).slice(-MASTER_LIMITS.reportChars);
          entry.say = oneLine(await think(reportPrompt(s.title, text, w.message, true), true), PLAN_LIMITS.say);
          entry.state = 'done';
        } catch (e) {
          entry.state = 'failed';
          entry.error = oneLine(errText(e), 300);
        }
        open.delete(entry.id);
        follow();
        publish(entry);
      })
      .catch((e: unknown) => app.log.warn('what a session answered could not be told', { session: s.id, error: errText(e) }));
  };
  // the feed: what every session says, as it says it, one short line each
  const feeds = new Map<string, { timer: NodeJS.Timeout; next: string | null }>();
  const feed = (sid: string, text: string) => {
    const session = stopped ? null : sessions.info(sid);
    if (!session || session.archived || session.hidden) return;
    const { title } = session;
    const held = feeds.get(sid);
    // a session that talks fast gets a line at most every other second: the newest one
    if (held) {
      held.next = text;
      return;
    }
    const entry = own({ do: 'says', sid, session: title, state: 'done' });
    entry.say = text;
    try {
      publish(entry);
    } catch (e) {
      app.log.warn('could not tell what a session said', { session: sid, error: errText(e) });
    }
    const timer = setTimeout(() => {
      const next = feeds.get(sid)?.next;
      feeds.delete(sid);
      if (next) feed(sid, next);
    }, MASTER_LIMITS.feedMs);
    timer.unref();
    feeds.set(sid, { timer, next: null });
  };
  app.onStop(() => {
    for (const f of feeds.values()) clearTimeout(f.timer);
    feeds.clear();
  });
  app.tap((ev, data) => {
    if (ev === 'session.deleted') watched.delete((data as { id: string }).id);
    if (ev !== 'session.message' || !readSettings().feed) return;
    const { sid, message } = data as EventPayloads['session.message'];
    if (message.role !== 'assistant') return;
    const said = gist(message.parts.map((p) => (p.type === 'text' && !p.parentToolUseId ? p.text : '')).join(' '));
    if (said) feed(sid, said);
  });

  /** Messages for a session that is at work, sent in order when its turn ends. */
  const waiting = new Map<string, Promise<void>>();
  async function deliver(sid: string, message: string): Promise<boolean> {
    if (!waiting.has(sid)) {
      try {
        await sessions.send(sid, message);
        watch(sid, message);
        return false;
      } catch (e) {
        if (!(e instanceof ProtoErr) || e.code !== 'conflict') throw e;
      }
    }
    const next = (waiting.get(sid) ?? Promise.resolve())
      .then(() => sessions.wait(sid))
      .then(() => sessions.send(sid, message))
      .then(() => watch(sid, message))
      .catch((e: unknown) => app.log.warn('a message of the master did not reach its session', { session: sid, error: errText(e) }))
      .finally(() => {
        if (waiting.get(sid) === next) waiting.delete(sid);
      });
    waiting.set(sid, next);
    return true;
  }

  async function act(pa: PlanAction, target: MasterSession | undefined, entry: MasterEntry, client: Client): Promise<MasterAction> {
    const a: MasterAction = { do: pa.do, state: 'done', ...(target ? { sid: target.id, session: target.title } : {}) };
    entry.actions.push(a);
    const need = <T>(v: T | undefined, what: string): T => {
      if (v === undefined) throw new ProtoErr('bad_request', what);
      return v;
    };
    try {
      if (pa.do === 'start') {
        const prompt = need(pa.prompt, 'a new session needs a first instruction');
        const known = folders();
        const cwd = pa.folder
          ? (known.find((f) => f === pa.folder) ?? known.find((f) => basename(f).toLowerCase() === pa.folder?.toLowerCase()) ?? pa.folder)
          : undefined;
        const profileId =
          profiles.list().find((p) => p.id === pa.account)?.id ??
          [...sessions.list()].sort((x, y) => y.updatedAt.localeCompare(x.updatedAt)).find((s) => s.kind === 'code')?.profileId ??
          need(profiles.list()[0]?.id, 'there is no account to start a session on');
        const made = await sessions.create({
          kind: 'code',
          profileId,
          prompt,
          ...(cwd ? { cwd } : {}),
          ...(pa.model ? { model: pa.model } : {}),
        });
        a.sid = made.id;
        watch(made.id, prompt);
        a.session = made.title;
        if (made.cwd) a.detail = made.cwd;
      } else {
        const s = need(target, 'no such session');
        if (pa.do === 'send') {
          const message = need(pa.message, 'nothing to send');
          a.detail = oneLine(message, 300);
          if (await deliver(s.id, message)) a.queued = true;
        } else if (pa.do === 'stop') {
          if (s.status !== 'running' && s.status !== 'waiting_approval') throw new ProtoErr('conflict', 'the session is not at work');
          sessions.interrupt(s.id);
        } else if (pa.do === 'approve' || pa.do === 'deny') {
          const asked = overview.of(s.id)?.approvals ?? [];
          if (!asked.length) throw new ProtoErr('not_found', 'nothing waits for an answer there');
          a.detail = asked.map((w) => oneLine(`${w.tool} ${w.detail}`, 200)).join('; ');
          const allow = pa.do === 'approve';
          const mode = readSettings().confirm;
          if (allow && (mode === 'always' || (mode === 'risky' && asked.some((w) => risky(w.tool, w.detail))))) {
            a.state = 'pending';
            entry.state = 'confirm';
            publish(entry);
            const ok = await ask(entry.id);
            entry.state = 'working';
            if (!ok) {
              a.state = 'skipped';
              return a;
            }
            a.state = 'done';
          }
          let answered = 0;
          for (const w of asked) {
            try {
              sessions.decide(s.id, w.aid, allow);
              answered++;
            } catch {
              /* answered meanwhile, by the user or a timeout */
            }
          }
          if (!answered) throw new ProtoErr('not_found', 'it was answered already');
        } else if (pa.do === 'report') {
          const text = transcriptText(sessions.get(s.id, { limit: 12 }).messages).slice(-MASTER_LIMITS.reportChars);
          const said = oneLine(await think(reportPrompt(s.title, text, entry.heard), true), PLAN_LIMITS.say);
          entry.say = entry.say ? `${entry.say} ${said}` : said;
        }
      }
    } catch (e) {
      a.state = 'failed';
      a.error = oneLine(errText(e), 300);
    }
    // what was done, never what was said
    if (a.state === 'done' && pa.do !== 'open' && pa.do !== 'report')
      app.audit({ clientId: client.id, op: 'master.say', summary: `master: ${pa.do} ${a.sid ? `session ${a.sid}` : ''}`.trim() });
    return a;
  }

  /** `sure`: the line is for the master beyond doubt (typed, or spoken with its name), so it must come to something. */
  async function run(entry: MasterEntry, client: Client, sure: boolean): Promise<void> {
    try {
      const cwds = new Map(sessions.list().map((s) => [s.id, s.cwd]));
      const byHandle = handles(overview.list());
      const prompt: PromptSession[] = [...byHandle].map(([handle, s]) => ({
        handle,
        title: s.title,
        status: s.status,
        account: label(s.profileId),
        model: s.model,
        folder: cwds.get(s.id) ?? null,
        doing: s.status === 'running' && s.action ? oneLine(`${s.action.tool} ${s.action.detail}`, 100) : '',
        waiting: s.approvals.map((p) => oneLine(`${p.tool} ${p.detail}`, 100)).join('; '),
        workers: s.workers.filter((w) => !w.endedAt).length,
      }));
      const ask = (again: boolean) =>
        think(
          plannerPrompt({
            sessions: prompt,
            folders: folders(),
            accounts: profiles.list().map((p) => ({ id: p.id, label: p.label })),
            // what the user said and what came of it: the lines the master adds itself hold what sessions wrote
            recent: entries(MASTER_LIMITS.entries)
              .filter((e) => e.id !== entry.id && e.heard)
              .slice(-PLAN_LIMITS.recent),
            heard: entry.heard,
            sure,
            ...(again ? { again } : {}),
          }),
        );
      let plan: Plan | null = parsePlan(await ask(false));
      if (!plan) throw new ProtoErr('internal', 'the master gave no plan');
      // a line that is surely for the master and came to nothing is asked once more, then told as not understood
      if (sure && !plan.actions.length && !plan.say) {
        plan = parsePlan(await ask(true)) ?? plan;
        if (!plan.actions.length && !plan.say) entry.unclear = true;
      }
      entry.say = plan.say;
      for (const pa of plan.actions) {
        await act(pa, pa.session ? byHandle.get(pa.session) : undefined, entry, client);
        if (entry.actions.length < plan.actions.length) publish(entry);
      }
      entry.state = entry.unclear || (entry.actions.length && entry.actions.every((a) => a.state === 'failed')) ? 'failed' : 'done';
    } catch (e) {
      entry.state = 'failed';
      entry.error = oneLine(errText(e), 300);
    }
    open.delete(entry.id);
    follow();
    // words that turned out not to be meant for it leave nothing behind
    if (stopped) return;
    if (entry.state === 'done' && !entry.actions.length && !entry.say) {
      app.db.prepare('DELETE FROM master_log WHERE id = ?').run(entry.id);
      app.emit('master.entry', { entry }, 'admin');
    } else publish(entry);
  }

  const status = (): MasterStatus => ({
    settings: readSettings(),
    account: shownAccount(),
    sessions: overview.list(),
    entries: entries(MASTER_LIMITS.entries),
  });
  app.op('master.status', { scope: 'admin', handler: status });

  app.op('master.set', {
    scope: 'admin',
    params: S.obj({
      profileId: { anyOf: [S.str({ minLength: 1, maxLength: 200 }), { type: 'null' }], optional: true },
      model: { anyOf: [S.str({ minLength: 1, maxLength: 200 }), { type: 'null' }], optional: true },
      wake: S.optBool(),
      wakeWord: S.optStr({ minLength: 2, maxLength: 30 }),
      followSec: S.optInt({ minimum: FOLLOW.min, maximum: FOLLOW.max }),
      pauseMs: S.optInt({ minimum: PAUSE.min, maximum: PAUSE.max }),
      speak: S.optBool(),
      report: S.optBool(),
      feed: S.optBool(),
      confirm: S.optStr({ enum: CONFIRMS }),
      view: S.optStr({ enum: MASTER_VIEWS }),
    }),
    audit: (p: Partial<MasterSettings>) => `master settings: ${Object.keys(p).join(', ')}`,
    handler: (p: Partial<MasterSettings>) => {
      if (p.profileId) profiles.get(p.profileId);
      if (p.wakeWord !== undefined && !WAKE_WORD.test(p.wakeWord))
        throw new ProtoErr('bad_request', 'the wake word is one word of letters');
      const next = { ...readSettings(), ...p };
      // a model belongs to its account
      if (p.profileId !== undefined && p.model === undefined) next.model = null;
      app.db
        .prepare(
          "INSERT INTO kv (key, value, updated_at) VALUES ('master', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .run(JSON.stringify(next), new Date().toISOString());
      const settings = readSettings();
      app.emit('master.updated', { settings, account: shownAccount() }, 'admin');
      return settings;
    },
  });

  let told: number[] = [];
  app.op('master.say', {
    scope: 'admin',
    params: S.obj({ text: S.str({ minLength: 1, maxLength: MASTER_LIMITS.text }), voice: S.optBool() }),
    handler: (p: { text: string; voice?: boolean }, { client }) => {
      const settings = readSettings();
      const following = Date.now() - spokenAt < settings.followSec * 1000 || asking.size > 0 || open.size > 0;
      const text = p.voice ? addressed(p.text, settings, following) : p.text.trim();
      // typed, or spoken with the master's name: beyond doubt for it
      const sure = !p.voice || addressed(p.text, { wake: true, wakeWord: settings.wakeWord }, false) !== null;
      if (text === null) return { heard: false };
      follow();
      // the wake word alone: the master listens for what comes next
      if (!text) return { heard: true };
      const yes = asking.size ? yesNo(text) : null;
      const waits = [...asking.keys()].at(-1);
      if (yes !== null && waits && answer(waits, yes)) return { heard: true };
      const now = Date.now();
      told = told.filter((t) => now - t < 60_000);
      if (told.length >= MASTER_LIMITS.perMinute)
        throw new ProtoErr('conflict', `at most ${MASTER_LIMITS.perMinute} lines for the master a minute`);
      told.push(now);
      const entry: MasterEntry = { id: app.newId(), at: new Date().toISOString(), heard: text, state: 'working', actions: [], say: '' };
      open.add(entry.id);
      publish(entry);
      // one line at a time; a line that cannot be told to its clients must not hold up the next
      chain = chain
        .then(() => run(entry, client, sure))
        .catch((e: unknown) => app.log.warn('a line for the master could not be finished', { error: errText(e) }));
      return { heard: true, entry };
    },
  });

  app.op('master.clear', {
    scope: 'admin',
    audit: () => 'clear the log of the master',
    handler: () => {
      // a line the master still works on stays: it is written again when it is done
      app.db.prepare('DELETE FROM master_log').run();
      app.emit('master.cleared', {}, 'admin');
      return {};
    },
  });

  app.op('master.confirm', {
    scope: 'admin',
    params: S.obj({ id: S.str({ minLength: 1, maxLength: 64 }), ok: S.bool() }),
    handler: (p: { id: string; ok: boolean }) => {
      if (!answer(p.id, p.ok)) throw new ProtoErr('not_found', 'that question is no longer open');
      return {};
    },
  });
}
