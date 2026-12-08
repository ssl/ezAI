// Scripted stand-in for the commands an update runs: a checkout that is some commits behind origin/main and moves when it is merged or reset.
import { basename } from 'node:path';
import type { UpdateCommit } from '../../../protocol/index.ts';
import type { Run, RunResult } from '../../src/lib/run.ts';

export interface FakeGitScript {
  head?: string;
  /** What origin/main has and the checkout lacks, newest first. */
  incoming?: UpdateCommit[];
  /** The paths those commits touch (the answer to `git diff --name-only`). */
  changed?: string[];
  /** Commits the checkout has and origin/main lacks. */
  ahead?: number;
  notGit?: boolean;
  noOrigin?: boolean;
  dirty?: boolean;
  /** Commands that fail, by how they start (e.g. 'npm ci', 'git fetch', 'node daemon/src/cli.ts preflight'), with their stderr. */
  fail?: Record<string, string>;
  /** What `git rev-list --count` prints instead of the two numbers. */
  count?: string;
}

export interface FakeGit {
  run: Run;
  /** Every command that ran, as one line (`node` for this Node's path). */
  calls: string[];
  head(): string;
  /** Back to the scripted start, e.g. to offer the same update again. */
  reset(): void;
}

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });

export function fakeGit(script: FakeGitScript = {}): FakeGit {
  const start = script.head ?? 'a'.repeat(40);
  let head = start;
  let incoming = script.incoming ?? [];
  const calls: string[] = [];

  const answer = (line: string): RunResult => {
    const failing = Object.keys(script.fail ?? {}).find((prefix) => line.startsWith(prefix));
    if (failing !== undefined) return { code: 1, stdout: '', stderr: script.fail?.[failing] ?? '' };
    if (script.notGit && line.startsWith('git ')) return { code: 128, stdout: '', stderr: 'fatal: not a git repository' };
    if (line === 'git rev-parse --show-prefix') return ok('\n');
    if (line === 'git rev-parse HEAD') return ok(`${head}\n`);
    if (line === 'git remote get-url origin')
      return script.noOrigin ? { code: 2, stdout: '', stderr: "error: No such remote 'origin'" } : ok('git@example.com:ezai.git\n');
    if (line === 'git fetch origin main') return ok();
    if (line === 'git rev-list --left-right --count HEAD...origin/main')
      return ok(script.count ?? `${script.ahead ?? 0}\t${incoming.length}\n`);
    if (line.startsWith('git log ')) return ok(incoming.map((c) => `${c.sha}\t${c.subject}\n`).join(''));
    if (line === 'git status --porcelain --untracked-files=no') return ok(script.dirty ? ' M web/app.js\n' : '');
    if (line === 'git merge --ff-only origin/main') {
      head = incoming[0]?.sha ?? head;
      incoming = [];
      return ok();
    }
    if (line.startsWith('git diff --name-only ')) return ok((script.changed ?? []).map((path) => `${path}\n`).join(''));
    if (line === 'git update-index -q --refresh') return ok();
    if (line.startsWith('git reset --keep ')) {
      head = line.slice('git reset --keep '.length);
      if (head === start) incoming = script.incoming ?? [];
      return ok();
    }
    if (line === 'npm ci' || line === 'npm run build') return ok();
    // the trial start, from the sources or from the build output
    if (line === 'node daemon/src/cli.ts preflight' || line === 'node daemon/dist/daemon/src/cli.js preflight') return ok();
    // a command nobody scripted is a bug in the code under test, not something to answer politely
    throw new Error(`fake git: unexpected command: ${line}`);
  };

  return {
    calls,
    head: () => head,
    reset() {
      head = start;
      incoming = script.incoming ?? [];
      calls.length = 0;
    },
    run: async (cmd, args) => {
      const line = [cmd === process.execPath ? 'node' : basename(cmd), ...args].join(' ');
      calls.push(line);
      return answer(line);
    },
  };
}
