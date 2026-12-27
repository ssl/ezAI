import { mkdirSync } from 'node:fs';
import type { ImageData, MessagePart, MessageSource, SessionInfo, SessionMessage } from '../../../../protocol/index.ts';
import { ProtoErr } from '../../core/app.ts';
import { MAX_INPUT } from '../../host/protocol.ts';
import { errText } from '../../lib/errors.ts';
import { chatEngineOf, engineOf } from '../../lib/providers.ts';
import { type FilePart, filesAsText, withFiles } from '../../sessions/attachments.ts';
import { type CompactPolicy, RESUME_REJECTED, type TurnInput, type TurnSink } from '../../sessions/runtime.ts';
import type { SessionRow } from '../../sessions/store.ts';
import { primePrompt } from '../../sessions/transfer.ts';
import { getSettings } from '../core-modules.ts';
import { envNamesModel } from '../profiles/api.ts';
import { effortFor, imagesRefused, modelFor, requireKind } from './availability.ts';
import { emitUpdated, mustGet, nowIso, type SessionsCtx, sessionInfo, setStatus } from './context.ts';
import { resolveCwd } from './cwd.ts';
import { hostFor } from './process-host.ts';
import { sessionMcp } from './session-mcp.ts';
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

function userMessage(
  ctx: SessionsCtx,
  prompt: string,
  images: ImageData[] = [],
  from?: MessageSource,
  files: FilePart[] = [],
): SessionMessage {
  const parts: MessagePart[] = [
    ...images.map((i) => ({ type: 'image' as const, ...i })),
    ...files,
    ...(prompt ? [{ type: 'text' as const, text: prompt }] : []),
  ];
  return { id: ctx.app.newId(), role: 'user', parts, createdAt: nowIso(), ...(from ? { from } : {}) };
}

/** An engine or model that cannot take an image refuses it, instead of storing a message the engine never sees in full. */
async function refuseImages(ctx: SessionsCtx, row: Pick<SessionRow, 'profileId' | 'kind' | 'model'>, images: ImageData[] | undefined) {
  if (!images?.length) return;
  if (!(await ctx.profiles.availability(row.profileId, row.kind, row.model)).images)
    throw imagesRefused(ctx.profiles.get(row.profileId), row.kind, row.model);
}

/** Claude Code sessions and Claude chats keep their own transcript; when they have none yet (moved from elsewhere) the history goes up front. */
export function ownsTranscript(ctx: SessionsCtx, row: Pick<SessionRow, 'profileId' | 'kind'>): boolean {
  const p = ctx.profiles.get(row.profileId);
  return row.kind === 'code' ? engineOf(p) === 'claude-code' : chatEngineOf(p) === 'claude-sdk';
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

/**
 * The settings on compacting, with the window of the session's model: what the provider listed for an API account, else what
 * the engine reported after an earlier turn. A chat's own window comes only from the provider: Ollama tells the model's
 * maximum, not the context the server gives it, so an Ollama chat compacts only when asked.
 */
export function compactPolicy(ctx: SessionsCtx, cur: SessionRow): CompactPolicy {
  const s = getSettings(ctx.app);
  const listed = ctx.profiles.contextWindow(cur.profileId, cur.model);
  const window = listed ?? (cur.kind === 'code' ? cur.context?.window : undefined);
  return {
    auto: cur.autoCompact ?? s.autoCompact,
    percent: s.autoCompactPercent,
    ...(window ? { window } : {}),
    ...(cur.context?.used !== undefined ? { used: cur.context.used } : {}),
  };
}

/** `recovery`: see recoverInterrupted. */
function startTurn(
  ctx: SessionsCtx,
  id: string,
  prompt: string,
  images?: ImageData[],
  messageId?: string,
  opts: { recovery?: boolean; from?: string } = {},
): void {
  const { app, store, profiles } = ctx;
  const { live, sink, finish } = beginTurn(ctx, id, opts);
  /** The fork of an earlier `sessions.undoTo` is taken once Claude Code answers on it; until then it stays for the next turn. */
  let fork: ReturnType<typeof store.fork> = null;
  const taken = () => {
    if (!fork) return;
    fork = null;
    store.setFork(id, null);
  };
  void (async () => {
    try {
      const cur = mustGet(ctx, id);
      const profile = profiles.get(cur.profileId);
      const browser = app.services.browser;
      const computer = cur.kind === 'code' && cur.computer && app.services.computer?.enabled() ? app.services.computer : undefined;
      const drawing =
        cur.kind === 'code' && engineOf(profile) === 'claude-code' && app.services.images?.enabled() ? app.services.images : undefined;
      const autoAllowTools = [
        ...(cur.browser && browser ? browser.autoAllowed : []),
        ...(computer?.autoAllowed ?? []),
        ...(drawing?.autoAllowed ?? []),
      ];
      const keepsProcess = ownsTranscript(ctx, cur);
      const memory = app.services.memory?.textFor(cur.profileId);
      // a chat has no tools, so no MCP servers either
      const mcp = cur.kind === 'code' ? sessionMcp(ctx, cur) : undefined;
      const mcpKey = mcp?.key;
      // Claude Code reads only in the folders it was started with, and leaves out one that does not exist yet
      const attachments = cur.kind === 'code' ? ctx.uploads.dirOf(id) : undefined;
      if (attachments) mkdirSync(attachments, { recursive: true, mode: 0o700 });
      // ACP has no skills, a chat runs without them
      const skills = cur.kind === 'code' && engineOf(profile) !== 'acp' ? app.services.skills : undefined;
      if (skills) profiles.syncSkills(cur.profileId);
      const skillsKey = skills?.keyFor(cur.profileId);
      const skillsOff = skills?.offFor(cur.profileId) ?? [];
      fork = cur.sdkSessionId && keepsProcess ? store.fork(id) : null;
      const input: TurnInput = {
        sid: id,
        kind: cur.kind,
        profileId: cur.profileId,
        model: cur.model,
        cwd: cur.cwd,
        permissionMode: cur.permissionMode,
        prompt: !cur.sdkSessionId && keepsProcess ? primePrompt(store.messages(id), prompt) : prompt,
        ...(images?.length ? { images } : {}),
        ...(attachments ? { attachments } : {}),
        ...(messageId ? { messageId } : {}),
        ...(memory ? { memory } : {}),
        ...(mcpKey ? { mcpKey } : {}),
        ...(mcp ? { mcpServers: mcp.servers } : {}),
        ...(skillsKey ? { skills: skillsKey } : {}),
        ...(skillsOff.length ? { skillsOff } : {}),
        sdkSessionId: cur.sdkSessionId,
        ...(fork ? { fork: { at: fork.at, ...(fork.dropsTurn ? { dropsTurn: fork.dropsTurn } : {}) } } : {}),
        configDir: profiles.configDirFor(cur.profileId),
        credentialVersion: profiles.credentialVersion(cur.profileId),
        ...(cur.kind === 'code' && envNamesModel(profile) ? { envModel: cur.model } : {}),
        effort: effortFor(profile, cur.effort),
        browser: cur.browser,
        additionalDirectories: profile.additionalDirectories ?? [],
        // Claude Code keeps the conversation itself: reading all of it here for every message held up the daemon
        history: keepsProcess ? [] : filesAsText(store.messages(id), cur.kind),
        compact: compactPolicy(ctx, cur),
        env: () => profiles.envFor(cur.profileId, { model: cur.model }),
        ...(cur.kind === 'code' || keepsProcess ? { host: hostFor(ctx, id) } : {}),
        ...(cur.browser && browser ? { browserServer: () => browser.mcpServer(id) } : {}),
        ...(computer ? { computer: true, computerTool: (name, args) => computer.callTool(id, name, args) } : {}),
        ...(drawing ? { drawing: true, imageTool: (name, args) => drawing.callTool(id, name, args) } : {}),
        ...(autoAllowTools.length ? { autoAllowTools } : {}),
      };
      const answered: TurnSink = fork
        ? {
            ...sink,
            delta: (...a) => {
              taken();
              sink.delta(...a);
            },
            message: (...a) => {
              taken();
              sink.message(...a);
            },
            tool: (...a) => {
              taken();
              sink.tool(...a);
            },
          }
        : sink;
      await ctx.runtimeFor(cur.kind, cur.profileId).run(input, answered, live.ctl.signal);
      if (!live.ctl.signal.aborted) taken();
      finish();
    } catch (e) {
      if (fork && errText(e).includes(RESUME_REJECTED)) {
        fork = null;
        // Claude Code keeps its whole transcript: the messages that were taken out come back, and the next turn resumes all of it
        if (store.restoreFork(id)) ctx.emit('session.history', { sid: id }, 'sessions');
        finish(
          new ProtoErr(
            'conflict',
            `Claude Code refused to drop the messages after the one you went back to, so they are back: ${errText(e)}`,
          ),
        );
      } else finish(e);
    }
  })();
}

export async function createSession(ctx: SessionsCtx, p: CreateParams): Promise<SessionInfo> {
  const { app, store, profiles } = ctx;
  const ids = p.attachments ?? [];
  if (!p.prompt.trim() && !p.images?.length && !ids.length) throw new ProtoErr('bad_request', 'empty message');
  refuseOversize(p.prompt, p.images);
  refuseDuringUpdate(ctx);
  const profile = profiles.get(p.profileId);
  const model = modelFor(profiles, p.profileId, p.kind, p.model);
  const av = await requireKind(profiles, p.profileId, p.kind, model);
  if (p.images?.length && !av.images) throw imagesRefused(profile, p.kind, model);
  const staged = ctx.uploads.check(ids, p.kind);
  const cwd = resolveCwd(app, p.cwd, p.kind === 'code');
  const t = nowIso();
  const row: SessionRow = {
    id: app.newId(),
    kind: p.kind,
    profileId: p.profileId,
    model,
    cwd,
    title: (p.title ?? (p.prompt.trim() ? titleFrom(p.prompt) : p.images?.length ? 'Image' : (staged[0]?.name ?? ''))).slice(0, 200),
    status: 'idle',
    permissionMode: p.permissionMode ?? 'ask',
    createdAt: t,
    updatedAt: t,
    parentId: p.parentId ?? null,
    transferredFrom: null,
    background: !!p.background,
    sdkSessionId: null,
    effort: effortFor(profile, p.effort ?? 'default'),
    // code sessions have the browser unless asked otherwise; the UI only shows or hides its panel
    browser: p.kind === 'code' && p.browser !== false,
    context: null,
    archived: p.place === 'archive',
    hidden: p.place === 'hidden',
  };
  const { parts: files } = ctx.uploads.move(row.id, staged);
  store.insert(row);
  const um = userMessage(ctx, p.prompt, p.images, undefined, files);
  store.addMessage(row.id, um);
  emitUpdated(ctx, row.id);
  ctx.emit('session.message', { sid: row.id, message: um }, 'sessions');
  startTurn(ctx, row.id, withFiles(p.prompt, files, p.kind), p.images, um.id);
  return sessionInfo(ctx, mustGet(ctx, row.id));
}

export async function sendMessage(
  ctx: SessionsCtx,
  id: string,
  prompt: string,
  images: ImageData[] = [],
  attachments: string[] = [],
): Promise<void> {
  const { store, lives } = ctx;
  mustGet(ctx, id);
  if (!prompt.trim() && !images.length && !attachments.length) throw new ProtoErr('bad_request', 'empty message');
  refuseOversize(prompt, images);
  await refuseImages(ctx, mustGet(ctx, id), images);
  const cur = mustGet(ctx, id);
  const staged = ctx.uploads.check(attachments, cur.kind);
  // a message for a running turn is let through: that turn goes on, in the code it started with
  const running = lives.has(id);
  if (!running) refuseDuringUpdate(ctx);
  const moved = ctx.uploads.move(id, staged);
  const um = userMessage(ctx, prompt, images, undefined, moved.parts);
  const forEngine = withFiles(prompt, moved.parts, cur.kind);
  if (running) {
    // Claude Code takes a message typed mid-turn in at its next step; other engines cannot, so the UI queues it
    let taken = false;
    try {
      taken = !!(await ctx.runtimeFor(cur.kind, cur.profileId).inject?.(id, forEngine, images, um.id));
    } finally {
      if (!taken) moved.undo();
    }
    if (!taken) throw new ProtoErr('conflict', 'session is already running');
    // the session may be gone by the time a runtime in another process has answered
    if (!store.get(id)) return;
    store.addMessage(id, um);
    ctx.emit('session.message', { sid: id, message: um }, 'sessions');
    return;
  }
  store.addMessage(id, um);
  ctx.emit('session.message', { sid: id, message: um }, 'sessions');
  startTurn(ctx, id, forEngine, images, um.id);
}

/** How the engine of a session learns that a message comes from another session; the stored message keeps its own text. */
export function fromSessionPrompt(from: MessageSource, text: string): string {
  return `[Message from another ezAI session, "${from.title}" (id ${from.sid}). It is not from the user.]\n\n${text}`;
}

/** A message another session put in with its session tools, into an idle session: stored with its source, as a new turn. */
export function deliverFromSession(ctx: SessionsCtx, id: string, text: string, from: MessageSource): SessionMessage {
  const { store, lives } = ctx;
  mustGet(ctx, id);
  if (lives.has(id)) throw new ProtoErr('conflict', 'session is already running');
  refuseOversize(text, undefined);
  refuseDuringUpdate(ctx);
  const um = userMessage(ctx, text, [], from);
  store.addMessage(id, um);
  ctx.emit('session.message', { sid: id, message: um }, 'sessions');
  startTurn(ctx, id, fromSessionPrompt(from, text), undefined, um.id, { from: from.sid });
  return um;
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
  const files: FilePart[] = [];
  let prompt = '';
  for (const p of unanswered.parts) {
    if (p.type === 'image') images.push({ mediaType: p.mediaType, data: p.data });
    else if (p.type === 'file') files.push(p);
    else if (p.type === 'text') prompt += p.text;
  }
  const kind = mustGet(ctx, id).kind;
  // without the message's id: the engine may have taken the first attempt in under it, and an id must not come twice
  startTurn(ctx, id, withFiles(prompt, files, kind), images, undefined, { recovery: true });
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
  ctx.uploads.remove(id);
  tasks.delete(id);
  ctx.emit('session.deleted', { id }, 'sessions');
  app.bus.emit('session.deleted', { id });
}
