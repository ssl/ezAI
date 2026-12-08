// `transfer` keeps the same session on another account; `handover` has a model write a handover document and starts a fresh session with it.
import type { SessionInfo, SessionKind, SessionMessage } from '../../../../protocol/index.ts';
import { ProtoErr } from '../../core/app.ts';
import { engineOf } from '../../lib/providers.ts';
import { oneOffDeadline, type TurnInput, type TurnSink } from '../../sessions/runtime.ts';
import type { SessionRow } from '../../sessions/store.ts';
import { copyTranscript, fallbackHandover, HANDOVER_INSTRUCTIONS, transcriptText } from '../../sessions/transfer.ts';
import { emitUpdated, mustGet, nowIso, type SessionsCtx, sessionInfo } from './context.ts';
import { createSession } from './lifecycle.ts';

/** Same session, same history, and between Claude Code accounts the same conversation (resume). */
export async function transferSession(ctx: SessionsCtx, id: string, toProfileId: string, model?: string): Promise<SessionInfo> {
  const { app, store, profiles, lives, procs } = ctx;
  const src = mustGet(ctx, id);
  if (lives.has(id)) throw new ProtoErr('conflict', 'session is running; interrupt it first');
  if (toProfileId === src.profileId) throw new ProtoErr('bad_request', 'session is already on this profile');
  const target = profiles.get(toProfileId);
  const srcProfile = profiles.get(src.profileId);
  if (src.kind === 'chat' && target.type !== 'ollama')
    throw new ProtoErr('bad_request', 'chat sessions can only be transferred to ollama profiles');
  // only Claude Code can move its own transcript to another account; elsewhere the next turn carries the history in the prompt
  const resumable = engineOf(srcProfile.type) === 'claude-code' && engineOf(target.type) === 'claude-code';
  if (resumable && src.kind === 'code' && src.sdkSessionId)
    copyTranscript(profiles.configDirFor(src.profileId), profiles.configDirFor(toProfileId), src.sdkSessionId);
  procs.get(id)?.close(); // the next turn starts Claude Code on the new account
  store.patch(id, {
    profileId: toProfileId,
    status: 'idle',
    ...(resumable ? {} : { sdkSessionId: null, context: null }),
    model: model ?? (srcProfile.type === target.type ? src.model : profiles.defaultModel(toProfileId)),
  });
  const note: SessionMessage = {
    id: app.newId(),
    role: 'system',
    parts: [{ type: 'text', text: `↪ ${srcProfile.label} → ${target.label}` }],
    createdAt: nowIso(),
  };
  store.addMessage(id, note);
  ctx.emit('session.message', { sid: id, message: note }, 'sessions');
  return emitUpdated(ctx, id) ?? sessionInfo(ctx, mustGet(ctx, id));
}

/** A handover document is one answer over the whole transcript; a writer that takes longer than this is stuck. */
const HANDOVER_TIMEOUT_MS = 10 * 60_000;

/** A one-off, read-only run on the writer profile. */
async function writeHandover(ctx: SessionsCtx, src: SessionRow, writerId: string, model: string | undefined): Promise<string> {
  const { store, profiles } = ctx;
  const messages = store.messages(src.id);
  const writer = profiles.get(writerId);
  const kind: SessionKind = writer.type === 'ollama' && src.kind === 'chat' ? 'chat' : 'code';
  const prompt = HANDOVER_INSTRUCTIONS + transcriptText(messages);
  let text = '';
  // runtimes report a limit from inside their stream callbacks, where nothing may throw: remember it and raise it after the run
  const seen: { limit: string | null } = { limit: null };
  const sink: TurnSink = {
    delta() {},
    tool() {},
    usage() {},
    sdkSession() {},
    rateLimit() {},
    models() {},
    message: (parts) => {
      for (const p of parts) if (p.type === 'text') text += p.text;
    },
    approval: async () => ({ allow: false }),
    limit: (m) => {
      seen.limit = m;
    },
  };
  const input: TurnInput = {
    sid: `handover-${src.id}`,
    kind,
    profileId: writerId,
    model: model ?? profiles.defaultModel(writerId),
    cwd: src.cwd,
    permissionMode: 'plan',
    prompt,
    sdkSessionId: null,
    configDir: profiles.configDirFor(writerId),
    effort: 'default',
    browser: false,
    additionalDirectories: [],
    history: [{ id: 'h', role: 'user', parts: [{ type: 'text', text: prompt }], createdAt: nowIso() }],
    env: () => profiles.envFor(writerId),
  };
  const deadline = oneOffDeadline(HANDOVER_TIMEOUT_MS);
  // inside the daemon: a host belongs to a session, and this run is none
  await ctx.localRuntimeFor(kind, writerId).run(input, sink, deadline);
  if (seen.limit !== null) throw new ProtoErr('limit_reached', seen.limit);
  if (deadline.aborted) throw new ProtoErr('unavailable', `${writer.label} did not finish the handover document in time`);
  return text.trim() || fallbackHandover(src.title, messages);
}

export async function handoverSession(
  ctx: SessionsCtx,
  id: string,
  toProfileId: string,
  model?: string,
  writerProfileId?: string,
): Promise<SessionInfo> {
  const { profiles } = ctx;
  const src = mustGet(ctx, id);
  const target = profiles.get(toProfileId);
  profiles.get(writerProfileId ?? toProfileId);
  const doc = await writeHandover(ctx, src, writerProfileId ?? toProfileId, writerProfileId ? undefined : model);
  return createSession(ctx, {
    kind: target.type === 'ollama' ? src.kind : 'code',
    profileId: toProfileId,
    model,
    cwd: src.cwd ?? undefined,
    permissionMode: src.permissionMode,
    prompt: doc,
    title: `Handover: ${src.title}`.slice(0, 60),
    parentId: src.id,
  });
}
