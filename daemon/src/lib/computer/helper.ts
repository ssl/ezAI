import { join } from 'node:path';
import { ezaiHome } from '../../core/config.ts';
import { errText } from '../errors.ts';
import { type Exec, type ExecResult, ensureSwiftBinary, execRun } from '../swift-build.ts';
import { ComputerError } from './driver.ts';
import { HELPER_SWIFT } from './helper-source.ts';

export { type Exec, type ExecResult, execRun };

export interface HelperOptions {
  /** The ezAI home; the helper goes in its `computer` folder. */
  home?: string;
  source?: string;
  swiftc?: (args: string[]) => Promise<void>;
}

/** The path of the helper binary, compiled with the system swiftc on first use and reused while the source stays the same. */
export async function ensureHelper(opts: HelperOptions = {}): Promise<string> {
  try {
    return await ensureSwiftBinary({
      dir: join(opts.home ?? ezaiHome(), 'computer'),
      prefix: 'helper',
      source: opts.source ?? HELPER_SWIFT,
      swiftc: opts.swiftc,
    });
  } catch (e) {
    throw new ComputerError(
      'helper',
      `swiftc failed to build the computer use helper. Install the command line tools with \`xcode-select --install\` and try again.\n${errText(e)}`,
    );
  }
}

export const ACCESSIBILITY_MESSAGE =
  'Accessibility permission is missing. Allow the app that runs ezAI (the ezAI app, or the terminal or node process that started it) in System Settings > Privacy & Security > Accessibility, then try again.';
export const SCREEN_MESSAGE =
  'Screen Recording permission is missing. Allow the app that runs ezAI (the ezAI app, or the terminal or node process that started it) in System Settings > Privacy & Security > Screen Recording, then try again.';

export interface RunHelperOptions extends HelperOptions {
  /** A helper binary to use as is, skipping the build. */
  path?: string;
  exec?: Exec;
}

/** Runs one helper command and returns its JSON reply. The command goes on stdin: text to type must not show in `ps`. */
export async function runHelper<T = Record<string, unknown>>(cmd: object, opts: RunHelperOptions = {}): Promise<T> {
  const path = opts.path ?? (await ensureHelper(opts));
  let r: ExecResult;
  try {
    r = await (opts.exec ?? execRun)(path, [], { timeout: 15_000, maxBuffer: 64 * 1024, input: JSON.stringify(cmd) });
  } catch (e) {
    throw new ComputerError('helper', `The computer use helper did not run: ${e instanceof Error ? e.message : String(e)}`);
  }
  const line = r.stdout.trim().split('\n').pop() ?? '';
  let reply: unknown;
  try {
    reply = JSON.parse(line);
  } catch {
    reply = null;
  }
  const obj = reply && typeof reply === 'object' && !Array.isArray(reply) ? (reply as Record<string, unknown>) : null;
  if (r.code === 0 && obj && !('error' in obj)) return obj as T;
  if (obj?.error === 'accessibility') throw new ComputerError('accessibility', ACCESSIBILITY_MESSAGE);
  if (obj?.error === 'screen') throw new ComputerError('screen', SCREEN_MESSAGE);
  const why = typeof obj?.message === 'string' ? obj.message : r.stderr.trim().split('\n')[0] || `exit code ${r.code}`;
  throw new ComputerError('helper', `The computer use helper failed: ${why}`);
}
