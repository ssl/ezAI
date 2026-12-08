import type { ImageData, MessagePart, SessionInfo, SessionMessage } from '../../../../protocol/index.ts';
import { ProtoErr } from '../../core/app.ts';
import { MAX_INPUT } from '../../host/protocol.ts';
import { engineOf, PROVIDERS } from '../../lib/providers.ts';
import type { TurnInput } from '../../sessions/runtime.ts';
import type { SessionRow } from '../../sessions/store.ts';
import { primePrompt } from '../../sessions/transfer.ts';
import { getSettings } from '../core-modules.ts';
import { emitUpdated, mustGet, nowIso, type SessionsCtx, sessionInfo, setStatus } from './context.ts';
import { resolveCwd } from './cwd.ts';
import { hostFor } from './process-host.ts';
import { text } from './texts.ts';
import { beginTurn } from './turns.ts';
import type { CreateParams } from './types.ts';

export function titleFrom(prompt: string): string {
  const line =
    prompt
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? 'Untitled';
  const t = line.replace(/\s+/g, ' ');
  return t.length > 60 ? `${t.slice(0, 59)}…` : t;
}

function userMessage(ctx: SessionsCtx, prompt: string, images: ImageData[] = []): SessionMessage {
  const parts: MessagePart[] = [
    ...images.map((i) => ({ type: 'image' as const, ...i })),
    ...(prompt ? [{ type: 'text' as const, text: prompt }] : []),
  ];
  return { id: ctx.app.newId(), role: 'user', parts, createdAt: nowIso() };
}

/** Codex and ACP sessions cannot pass an image on, so it is refused instead of stored as a message the engine never sees in full. */
function refuseDroppedImages(ctx: SessionsCtx, profileId: string, images: ImageData[] | undefined): void {
  if (!images?.length) return;
  const provider = PROVIDERS[ctx.profiles.get(profileId).type];
  if (!provider.images) throw new ProtoErr('bad_request', `${provider.name} sessions cannot take images`);
}

/** A frame the session host cannot read ends its connection, and the daemon would send the same frame again on every reconnect. */
function refuseOversize(prompt: string, images: ImageData[] | undefined): void {
  const size = JSON.stringify(prompt).length + (images ?? []).reduce((n, i) => n + i.data.length, 0);
  if (size > MAX_INPUT) throw new ProtoErr('bad_request', `message is larger than ${MAX_INPUT / (1024 * 1024)} MB`);
}

/** No new turn while ezAI replaces its own code or runs code older than what is on disk: its host would start from files this daemon does not match. */
function refuseDuringUpdate(ctx: SessionsCtx): void {
  const blocked = ctx.app.services.update?.blocked();
  if (blocked) throw new ProtoErr('unavailable', blocked);
}

/** `recovery`: see recoverInterrupted. */
function startTurn(
  ctx: SessionsCtx,
  id: string,
  prompt: string,
  images?: ImageData[],
  messageId?: string,
  opts: { recovery?: boolean } = {},
): void {
  const { app, store, profiles } = ctx;
  const { live, sink, finish } = beginTurn(ctx, id, opts);
  void (async () => {
    try {
      const cur = mustGet(ctx, id);
      const browser = app.services.browser;
      const input: TurnInput = {
        sid: id,
        kind: cur.kind,
        profileId: cur.profileId,
        model: cur.model,
        cwd: cur.cwd,
        permissionMode: cur.permissionMode,
        // a Claude Code session without its own transcript (moved from another provider) gets the history up front
        prompt:
          cur.kind === 'code' && !cur.sdkSessionId && engineOf(profiles.get(cur.profileId).type) === 'claude-code'
            ? primePrompt(store.messages(id), prompt)
            : prompt,
        ...(images?.length ? { images } : {}),
        ...(messageId ? { messageId } : {}),
        sdkSessionId: cur.sdkSessionId,
        configDir: profiles.configDirFor(cur.profileId),
        credentialVersion: profiles.credentialVersion(cur.profileId),
        effort: cur.effort,
        browser: cur.browser,
        additionalDirectories: profiles.get(cur.profileId).additionalDirectories ?? [],
        history: store.messages(id),
        env: () => profiles.envFor(cur.profileId),
        ...(cur.kind === 'code' ? { host: hostFor(ctx, id) } : {}),
        ...(cur.browser && browser ? { browserServer: () => browser.mcpServer(id), autoAllowTools: browser.autoAllowed } : {}),
      };
      await ctx.runtimeFor(cur.kind, cur.profileId).run(input, sink, live.ctl.signal);
      finish();
    } catch (e) {
      finish(e);
    }
  })();
}

export async function createSession(ctx: SessionsCtx, p: CreateParams): Promise<SessionInfo> {
  const { app, store, profiles } = ctx;
  if (!p.prompt.trim() && !p.images?.length) throw new ProtoErr('bad_request', 'empty message');
  refuseOversize(p.prompt, p.images);
  refuseDuringUpdate(ctx);
  const profile = profiles.get(p.profileId);
  if (p.kind === 'chat' && profile.type !== 'ollama')
    throw new ProtoErr('bad_request', "kind 'chat' is only available for ollama profiles");
  refuseDroppedImages(ctx, p.profileId, p.images);
  const cwd = resolveCwd(app, p.cwd, p.kind === 'code');
  const t = nowIso();
  const row: SessionRow = {
    id: app.newId(),
    kind: p.kind,
    profileId: p.profileId,
    model: p.model ?? profiles.defaultModel(p.profileId),
    cwd,
    title: (p.title ?? (p.prompt.trim() ? titleFrom(p.prompt) : 'Image')).slice(0, 200),
    status: 'idle',
    permissionMode: p.permissionMode ?? 'ask',
    createdAt: t,
    updatedAt: t,
    parentId: p.parentId ?? null,
    transferredFrom: null,
    background: !!p.background,
    sdkSessionId: null,
    effort: p.effort ?? 'default',
    // code sessions have the browser unless asked otherwise; the UI only shows or hides its panel
    browser: p.kind === 'code' && p.browser !== false,
    context: null,
  };
  store.insert(row);
  const um = userMessage(ctx, p.prompt, p.images);
  store.addMessage(row.id, um);
  emitUpdated(ctx, row.id);
  ctx.emit('session.message', { sid: row.id, message: um }, 'sessions');
  startTurn(ctx, row.id, p.prompt, p.images, um.id);
  return sessionInfo(ctx, mustGet(ctx, row.id));
}

export async function sendMessage(ctx: SessionsCtx, id: string, prompt: string, images: ImageData[] = []): Promise<void> {
  const { store, lives } = ctx;
  mustGet(ctx, id);
  if (!prompt.trim() && !images.length) throw new ProtoErr('bad_request', 'empty message');
  refuseOversize(prompt, images);
  refuseDroppedImages(ctx, mustGet(ctx, id).profileId, images);
  const um = userMessage(ctx, prompt, images);
  if (lives.has(id)) {
    // Claude Code takes a message typed mid-turn in at its next step; other engines cannot, so the UI queues it
    const cur = mustGet(ctx, id);
    if (!(await ctx.runtimeFor(cur.kind, cur.profileId).inject?.(id, prompt, images, um.id)))
      throw new ProtoErr('conflict', 'session is already running');
    // the session may be gone by the time a runtime in another process has answered
    if (!store.get(id)) return;
    store.addMessage(id, um);
    ctx.emit('session.message', { sid: id, message: um }, 'sessions');
    return;
  }
  // a message for a running turn was let through above: that turn goes on, in the code it started with
  refuseDuringUpdate(ctx);
  store.addMessage(id, um);
  ctx.emit('session.message', { sid: id, message: um }, 'sessions');
  startTurn(ctx, id, prompt, images, um.id);
}

/** What the engine is told when its turn was cut off after it had begun to answer. Not stored as a message. */
const CONTINUE_PROMPT = 'ezAI restarted while you were working and your last turn was cut off. Continue where you left off.';

/**
 * Says in the transcript that the turn was cut off and continues on the same provider session. A turn that was itself
 * a continuation is not continued a second time, so a session that takes the daemon down cannot do so for ever.
 */
export function recoverInterrupted(ctx: SessionsCtx, id: string): void {
  const { app, store } = ctx;
  if (ctx.stopping || ctx.lives.has(id) || !store.get(id)) return;
  const last = store.lastMessage(id);
  const again = store.isRecovery(id);
  const updating = !again && !!app.services.update?.blocked();
  const why = text(getSettings(app).language, again ? 'interruptedAgain' : updating ? 'interruptedByUpdate' : 'restarted');
  const note: SessionMessage = { id: app.newId(), role: 'system', parts: [{ type: 'text', text: `⚠ ${why}` }], createdAt: nowIso() };
  store.addMessage(id, note);
  ctx.emit('session.message', { sid: id, message: note }, 'sessions');
  if (again || updating) {
    store.setRecovery(id, false);
    setStatus(ctx, id, 'idle');
    return;
  }
  const unanswered = last?.role === 'user' ? store.messages(id).find((m) => m.id === last.id) : undefined;
  if (!unanswered) {
    startTurn(ctx, id, CONTINUE_PROMPT, undefined, undefined, { recovery: true });
    return;
  }
  const images: ImageData[] = [];
  let prompt = '';
  for (const p of unanswered.parts) {
    if (p.type === 'image') images.push({ mediaType: p.mediaType, data: p.data });
    else if (p.type === 'text') prompt += p.text;
  }
  // without the message's id: the engine may have taken the first attempt in under it, and an id must not come twice
  startTurn(ctx, id, prompt, images, undefined, { recovery: true });
}

export async function removeSession(ctx: SessionsCtx, id: string): Promise<void> {
  const { app, store, lives, procs, tasks } = ctx;
  mustGet(ctx, id);
  const live = lives.get(id);
  if (live) {
    live.ctl.abort();
    await Promise.race([live.done, new Promise((r) => setTimeout(r, 5000))]);
  }
  procs.get(id)?.close();
  await ctx.hosts?.remove(id);
  store.delete(id); // takes its messages and remembered approvals along
  tasks.delete(id);
  ctx.emit('session.deleted', { id }, 'sessions');
  app.bus.emit('session.deleted', { id });
}
