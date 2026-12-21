import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ComputerDriver, ComputerError, type Display, type Point } from './driver.ts';
import { type Exec, execRun, type RunHelperOptions, runHelper, SCREEN_MESSAGE } from './helper.ts';

export interface MacDriverOptions extends RunHelperOptions {
  /** Where screenshots are taken before they are read; a private folder is made in it per shot. */
  tmpDir?: string;
}

interface Info {
  screen: boolean;
  accessibility: boolean;
  display: Display;
}

const SETTINGS_URL = {
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
} as const;

const MAX_SIDE = 8192;

async function mustRun(exec: Exec, file: string, args: string[], timeout: number): Promise<void> {
  let r: Awaited<ReturnType<Exec>>;
  try {
    r = await exec(file, args, { timeout });
  } catch (e) {
    throw new ComputerError('helper', `${file} did not run: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (r.code !== 0) throw new ComputerError('helper', `${file} failed: ${r.stderr.trim().split('\n')[0] || `exit code ${r.code}`}`);
}

/** Computer use on macOS: events through the Swift helper, screenshots through screencapture and sips. */
export function macDriver(opts: MacDriverOptions = {}): ComputerDriver {
  const exec = opts.exec ?? execRun;
  const run = <T = Record<string, unknown>>(cmd: object) => runHelper<T>(cmd, opts);
  const info = () => run<Info>({ op: 'info' });
  const act = async (cmd: object) => {
    await run(cmd);
  };
  return {
    async permissions() {
      const i = await info();
      return { screen: i.screen === true, accessibility: i.accessibility === true };
    },
    async display() {
      return (await info()).display;
    },
    async screenshot(size) {
      const { width, height } = size;
      for (const n of [width, height]) {
        if (!Number.isInteger(n) || n < 1 || n > MAX_SIDE)
          throw new ComputerError('helper', `Screenshot size must be whole pixels from 1 to ${MAX_SIDE}`);
      }
      // without the permission screencapture still succeeds, with only the wallpaper in it
      if (!(await info()).screen) throw new ComputerError('screen', SCREEN_MESSAGE);
      const dir = await mkdtemp(join(opts.tmpDir ?? tmpdir(), 'ezai-screen-'));
      try {
        const raw = join(dir, 'screen.png');
        const out = join(dir, 'screen.jpg');
        await mustRun(exec, 'screencapture', ['-x', '-m', '-t', 'png', raw], 15_000);
        await mustRun(
          exec,
          'sips',
          ['-z', String(height), String(width), '-s', 'format', 'jpeg', '-s', 'formatOptions', '80', raw, '--out', out],
          30_000,
        );
        return { data: (await readFile(out)).toString('base64'), mimeType: 'image/jpeg' };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    cursor: () => run<Point>({ op: 'cursor' }),
    move: (p) => act({ op: 'move', x: p.x, y: p.y }),
    click: (p, button, count, modifiers) => act({ op: 'click', x: p.x, y: p.y, button, count, modifiers }),
    drag: (from, to) => act({ op: 'drag', from, to }),
    scroll: (p, dx, dy) => act({ op: 'scroll', x: p.x, y: p.y, dx, dy }),
    key: (strokes) => act({ op: 'key', strokes }),
    type: (text) => act({ op: 'type', text }),
    async openSettings(pane) {
      await mustRun(exec, 'open', [SETTINGS_URL[pane]], 15_000);
    },
  };
}

export function computerDriverFor(platform: NodeJS.Platform = process.platform): ComputerDriver | null {
  return platform === 'darwin' ? macDriver() : null;
}
