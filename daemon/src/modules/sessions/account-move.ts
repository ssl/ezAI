// `transfer` keeps the same session on another account; `handover` has a model write a handover document and starts a fresh session with it.
import type { SessionInfo, SessionKind, SessionMessage } from '../../../../protocol/index.ts';
import { ProtoErr } from '../../core/app.ts';
import type { ProfileConfig } from '../../core/config.ts';
import { chatEngineOf, engineOf } from '../../lib/providers.ts';
import { oneOffDeadline, type TurnInput, type TurnSink } from '../../sessions/runtime.ts';
import type { SessionRow } from '../../sessions/store.ts';
import { copyTranscript, fallbackHandover, HANDOVER_INSTRUCTIONS, transcriptText } from '../../sessions/transfer.ts';
import { modelFor, requireKind } from './availability.ts';
import { emitUpdated, mustGet, nowIso, type SessionsCtx, sessionInfo } from './context.ts';
import { createSession } from './lifecycle.ts';

/**
 * Whether two Claude Code accounts talk to the same backend, so a transcript of one can be resumed on the other. A
 * transcript holds the provider's thinking signatures, which another provider would refuse; Ollama is a backend of its own.
 */
export function sameBackend(a: ProfileConfig, b: ProfileConfig): boolean {
  if (a.type !== b.type) return false;
  return a.type !== 'api' || (!!a.codeBaseUrl && a.codeBaseUrl === b.codeBaseUrl);
}

/** The model ids of one account mean the same on the other. */
function sameModels(a: ProfileConfig, b: ProfileConfig): boolean {
  if (a.type !== b.type) return false;
  return a.type !== 'api' || (a.preset === b.preset && a.baseUrl === b.baseUrl);
}

/** Same session, same history, and between Claude Code accounts the same conversation (resume). */
export async function transferSession(ctx: SessionsCtx, id: string, toProfileId: string, model?: string): Promise<SessionInfo> {
  const { app, store, profiles, lives, procs } = ctx;
  const src = mustGet(ctx, id);
  if (lives.has(id)) throw new ProtoErr('conflict', 'session is running; interrupt it first');
  if (toProfileId === src.profileId) throw new ProtoErr('bad_request', 'session is already on this profile');
  const target = profiles.get(toProfileId);
  const srcProfile = profiles.get(src.profileId);
  const nextModel = modelFor(profiles, toProfileId, src.kind, model ?? (sameModels(srcProfile, target) ? src.model : undefined));
  await requireKind(profiles, toProfileId, src.kind, nextModel);
  // only Claude Code can move its own transcript to another account; elsewhere the next turn carries the history in the prompt
  const resumable =
    src.kind === 'code'
      ? engineOf(srcProfile) === 'claude-code' && engineOf(target) === 'claude-code' && sameBackend(srcProfile, target)
      : chatEngineOf(srcProfile) === 'claude-sdk' && chatEngineOf(target) === 'claude-sdk';
  if (resumable && src.sdkSessionId)
    copyTranscript(profiles.configDirFor(src.profileId), profiles.configDirFor(toProfileId), src.sdkSessionId);
  procs.get(id)?.close(); // the next turn starts Claude Code on the new account
  store.patch(id, {
    profileId: toProfileId,
    status: 'idle',
    ...(resumable ? {} : { sdkSessionId: null, context: null }),
    model: nextModel,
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
  // a direct chat client is the lightest writer; Claude Code, Codex and ACP write it read-only in code mode
  let kind: SessionKind = 'code';
  let writerModel = model ?? profiles.defaultModel(writerId, 'code');
  const ce = chatEngineOf(writer);
  if (ce === 'api' || ce === 'ollama') {
    const chatModel = model ?? profiles.defaultModel(writerId, 'chat');
    if (chatModel && (await profiles.availability(writerId, 'chat', chatModel)).ok) {
      kind = 'chat';
      writerModel = chatModel;
    }
  }
  if (!writerModel) throw new ProtoErr('bad_request', `pick a model for ${writer.label} to write the handover`);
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
    model: writerModel,
    cwd: src.cwd,
    permissionMode: 'plan',
    prompt,
    sdkSessionId: null,
    configDir: profiles.configDirFor(writerId),
    effort: 'default',
    browser: false,
    additionalDirectories: [],
    history: [{ id: 'h', role: 'user', parts: [{ type: 'text', text: prompt }], createdAt: nowIso() }],
    env: () => profiles.envFor(writerId, { model: writerModel }),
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
  profiles.get(toProfileId);
  profiles.get(writerProfileId ?? toProfileId);
  // the session goes on as the kind it was where the target can run it, else as the other one
  const other: SessionKind = src.kind === 'code' ? 'chat' : 'code';
  const runs = async (k: SessionKind) => {
    const m = model ?? profiles.defaultModel(toProfileId, k);
    return !!m && (await profiles.availability(toProfileId, k, m)).ok;
  };
  const kind = (await runs(src.kind)) || !(await runs(other)) ? src.kind : other;
  const doc = await writeHandover(ctx, src, writerProfileId ?? toProfileId, writerProfileId ? undefined : model);
  return createSession(ctx, {
    kind,
    profileId: toProfileId,
    model,
    cwd: src.cwd ?? undefined,
    permissionMode: src.permissionMode,
    prompt: doc,
    title: `Handover: ${src.title}`.slice(0, 60),
    parentId: src.id,
  });
}
