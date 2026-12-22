// A run that belongs to no session: one prompt in, the answer out as text. Nothing is stored and nothing is asked: a
// tool that needs approval is refused, and code engines run in plan mode.
import type { SessionKind } from '../../../../protocol/index.ts';
import type { SessionHost, TurnInput, TurnSink } from '../../sessions/runtime.ts';
import { nowIso, type SessionsCtx } from './context.ts';

export interface OneOff {
  /** Names the run to its engine; with `warm` the process kept under this name takes the next run as well. */
  sid: string;
  kind: SessionKind;
  profileId: string;
  model: string;
  prompt: string;
  cwd?: string | null;
  signal: AbortSignal;
  /** Keep the engine's process for the next run where the engine can (Claude), continuing the conversation `sdkSessionId` names. */
  warm?: { sdkSessionId: string | null };
}

export interface OneOffResult {
  text: string;
  /** The account's usage limit was hit: what the engine said. */
  limit: string | null;
  /** The engine's own conversation, to continue it with `warm`. */
  sdkSessionId: string | null;
}

/** A process kept between runs reports to nobody. */
const NO_HOST: SessionHost = { task() {}, part() {}, autoTurn: () => null, process() {} };

export async function runOneOff(ctx: SessionsCtx, o: OneOff): Promise<OneOffResult> {
  const { profiles } = ctx;
  const out: OneOffResult = { text: '', limit: null, sdkSessionId: o.warm?.sdkSessionId ?? null };
  // runtimes report a limit from inside their stream callbacks, where nothing may throw: it is remembered and returned
  const sink: TurnSink = {
    delta() {},
    tool() {},
    usage() {},
    rateLimit() {},
    models() {},
    sdkSession: (id) => {
      out.sdkSessionId = id;
    },
    message: (parts) => {
      for (const p of parts) if (p.type === 'text') out.text += p.text;
    },
    approval: async () => ({ allow: false }),
    limit: (m) => {
      out.limit = m;
    },
  };
  const input: TurnInput = {
    sid: o.sid,
    kind: o.kind,
    profileId: o.profileId,
    model: o.model,
    cwd: o.cwd ?? null,
    permissionMode: 'plan',
    prompt: o.prompt,
    sdkSessionId: o.warm?.sdkSessionId ?? null,
    configDir: profiles.configDirFor(o.profileId),
    effort: 'default',
    browser: false,
    additionalDirectories: [],
    history: [{ id: 'h', role: 'user', parts: [{ type: 'text', text: o.prompt }], createdAt: nowIso() }],
    env: () => profiles.envFor(o.profileId, { model: o.model }),
    ...(o.warm ? { host: NO_HOST } : {}),
  };
  // inside the daemon: a session host belongs to a session, and this run is none
  await ctx.localRuntimeFor(o.kind, o.profileId).run(input, sink, o.signal);
  return out;
}
