import type { MessagePart, SessionKind, SessionMessage } from '../../../../protocol/index.ts';
import { type Client, ProtoErr } from '../../core/app.ts';
import { errText } from '../../lib/errors.ts';
import { chatEngineOf, engineOf } from '../../lib/providers.ts';
import { looksLikeLimit } from '../../sessions/claude-sdk-mapping.ts';
import { estimateTokens, summaryTurn } from '../../sessions/compaction.ts';
import type { TurnSink } from '../../sessions/runtime.ts';
import { getSettings } from '../core-modules.ts';
import { requestApproval } from './approvals.ts';
import { emitUpdated, type LiveTurn, mustGet, nowIso, type SessionsCtx, setStatus } from './context.ts';
import { text } from './texts.ts';

/** How long streamed text is gathered before it goes out as one frame: shorter than the eye notices. */
const DELTA_MS = 40;

const hearsSessions = (c: Client): boolean => c.scopes.has('admin') || c.scopes.has('sessions');

/** For a client that connected after the message began. */
export function catchUpStream(ctx: SessionsCtx, id: string, client: Client): void {
  const live = ctx.lives.get(id);
  live?.flush();
  const open = live?.open;
  // also to a client that had the chunks: the view that showed them may be gone, and the one asking now starts empty
  if (!open || !hearsSessions(client)) return;
  open.seen.add(client);
  for (const part of ['thinking', 'text'] as const)
    if (open[part]) ctx.app.emitTo(client, 'session.delta', { sid: id, messageId: open.id, part, text: open[part], catchUp: true });
}

/** Codex gets the mode with turn/start, so a change during a turn waits for the next one. */
function takesModePerTurn(ctx: SessionsCtx, profileId: string, kind: SessionKind): boolean {
  try {
    return kind === 'code' && engineOf(ctx.profiles.get(profileId)) === 'codex';
  } catch {
    return false;
  }
}

export interface BegunTurn {
  live: LiveTurn;
  sink: TurnSink;
  finish(err?: unknown): void;
}

/** `resume` re-opens a turn whose runtime outlived a daemon restart: tool parts that arrive next go to the assistant message the turn had reached. */
export function beginTurn(ctx: SessionsCtx, id: string, opts: { resume?: boolean; recovery?: boolean; from?: string } = {}): BegunTurn {
  const { app, store, lives, profiles } = ctx;
  const row = mustGet(ctx, id);
  // a user message at the end means the turn had not answered yet: nothing to continue on
  const last = opts.resume ? store.lastMessage(id) : null;
  const live: LiveTurn = {
    ctl: new AbortController(),
    pending: new Map(),
    requests: new Map(),
    curMsg: last?.role === 'assistant' ? last.id : null,
    open: null,
    flush: () => flush(),
    done: Promise.resolve(),
    finish: (e) => finish(e),
    ...(takesModePerTurn(ctx, row.profileId, row.kind) ? { fixedMode: row.permissionMode } : {}),
    ...(opts.from ? { from: opts.from } : {}),
  };
  let settle!: () => void;
  live.done = new Promise<void>((r) => {
    settle = r;
  });
  lives.set(id, live);
  // a turn that is picked up keeps its recovery flag
  if (!opts.resume) store.setRecovery(id, !!opts.recovery);
  setStatus(ctx, id, 'running');
  let limited = false,
    failed = false;
  // Claude Code chats resume their own transcript and report subscription windows, like code sessions
  const claudeChat = () => {
    try {
      return chatEngineOf(profiles.get(row.profileId)) === 'claude-sdk';
    } catch {
      return false;
    }
  };
  const ownSession = row.kind === 'code' || claudeChat();

  /** Streamed text that is on its way out: the engine hands it over a word at a time, and a frame per word per session adds up. */
  let held: { messageId: string; part: 'text' | 'thinking'; text: string } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    const h = held;
    held = null;
    if (!h || !live.open) return;
    for (const c of live.open.seen) {
      if (!app.clients.has(c)) continue;
      try {
        app.emitTo(c, 'session.delta', { sid: id, ...h });
      } catch (e) {
        // on a timer nobody catches: one client whose connection breaks must not take the daemon down
        app.log.warn('could not send streamed text', { session: id, error: errText(e) });
      }
    }
  };

  const direct: TurnSink = {
    delta: (messageId, part, text) => {
      if (held && (held.messageId !== messageId || held.part !== part)) flush();
      // only clients there from the first chunk get the stream; a later one is sent what it missed with sessions.get, so nobody sees a text with a hole
      if (live.open?.id !== messageId)
        live.open = { id: messageId, text: '', thinking: '', seen: new Set([...app.clients].filter(hearsSessions)) };
      live.open[part] += text;
      if (held) held.text += text;
      else held = { messageId, part, text };
      timer ??= setTimeout(flush, DELTA_MS);
    },
    message: (parts, model, mid) => {
      const message: SessionMessage = {
        id: mid && !store.hasMessage(mid) ? mid : app.newId(),
        role: 'assistant',
        parts,
        createdAt: nowIso(),
        ...(model ? { model } : {}),
      };
      store.addMessage(id, message);
      live.curMsg = message.id;
      if (mid === undefined || live.open?.id === mid) live.open = null;
      ctx.emit('session.message', { sid: id, message }, 'sessions');
    },
    tool: (part: MessagePart) => {
      ctx.emit('session.tool', { sid: id, part }, 'sessions');
      if (live.curMsg) store.appendParts(live.curMsg, [part]);
      else {
        const message: SessionMessage = { id: app.newId(), role: 'assistant', parts: [part], createdAt: nowIso() };
        store.addMessage(id, message); // silent: the part already went out as session.tool
        live.curMsg = message.id;
      }
    },
    approval: (req) => requestApproval(ctx, id, live, req),
    rateLimit: (info) => {
      try {
        const c = store.get(id);
        if (c && ownSession) profiles.recordLimit(c.profileId, info);
      } catch {
        /* best effort */
      }
    },
    usage: (u) => {
      const cur = store.get(id);
      if (!cur) return; // deleted while the turn was still winding down
      if (u.context) {
        // the window the server reports for the model, where ezAI knows it: Codex reports the part it lets itself use (95%),
        // and only the window it was started with
        const window = profiles.contextWindow(cur.profileId, cur.model) ?? u.context.window;
        store.patch(id, { context: { used: u.context.used, window } });
        emitUpdated(ctx, id);
      }
      // Claude Code prices every model at Anthropic's list prices, which says nothing about another provider's bill
      const { costUsd, ...tokens } = u;
      const priced = costUsd !== undefined && profiles.list().find((p) => p.id === cur.profileId)?.type !== 'api' ? { costUsd } : {};
      const data = { sid: id, profileId: cur.profileId, model: cur.model, ...tokens, ...priced };
      ctx.emit('session.usage', data, 'sessions');
      app.bus.emit('session.usage', data);
    },
    sdkSession: (sdkId) => {
      if (ownSession) store.patch(id, { sdkSessionId: sdkId });
    },
    models: (options) => profiles.recordModels(row.profileId, options),
    cutOff: () => {
      const note: SessionMessage = {
        id: app.newId(),
        role: 'system',
        parts: [{ type: 'text', text: `⚠ ${text(getSettings(app).language, 'cutOff')}` }],
        createdAt: nowIso(),
      };
      store.addMessage(id, note);
      ctx.emit('session.message', { sid: id, message: note }, 'sessions');
    },
    compacting: () => ctx.emit('session.compacting', { sid: id }, 'sessions'),
    compacted: (c) => {
      if (!store.get(id)) return;
      const note: SessionMessage = {
        id: app.newId(),
        role: 'system',
        parts: [
          {
            type: 'compaction',
            auto: c.auto,
            ...(c.summary ? { summary: c.summary } : {}),
            ...(c.tokensBefore !== undefined ? { tokensBefore: c.tokensBefore } : {}),
          },
        ],
        createdAt: nowIso(),
      };
      store.addMessage(id, note);
      // the reply that follows is a message of its own, after the note
      live.curMsg = null;
      // an ezAI chat starts again from its summary; Claude Code and Codex report their new fill with the turn's usage
      const window = store.get(id)?.context?.window;
      if (c.summary && window) {
        store.patch(id, { context: { used: estimateTokens(summaryTurn(c.summary)), window } });
        emitUpdated(ctx, id);
      }
      ctx.emit('session.message', { sid: id, message: note }, 'sessions');
    },
    limit: (message) => {
      limited = true;
      setStatus(ctx, id, 'limit_reached');
      ctx.emit('session.error', { sid: id, code: 'limit_reached', message }, 'sessions');
    },
  };

  // whatever else happens in the turn comes after the text before it
  const sink: TurnSink = {
    ...direct,
    message: (...a) => {
      flush();
      direct.message(...a);
    },
    tool: (...a) => {
      flush();
      direct.tool(...a);
    },
    approval: (...a) => {
      flush();
      return direct.approval(...a);
    },
    limit: (...a) => {
      flush();
      direct.limit(...a);
    },
  };

  /** Recording the outcome may fail (the store, a listener); the turn ends all the same, or its session stays busy for good. */
  const record = (step: () => void) => {
    try {
      step();
    } catch (err) {
      app.log.warn('could not record the end of a turn', { session: id, error: errText(err) });
    }
  };

  /** Never throws: callers settle a turn from a catch block, where nothing is left to catch it. */
  const finish = (e?: unknown) => {
    if (lives.get(id) !== live) return;
    flush();
    if (ctx.stopping) {
      lives.delete(id);
      settle();
      return;
    }
    record(() => {
      if (!e || live.ctl.signal.aborted || !store.get(id)) return;
      const message = errText(e);
      if (looksLikeLimit(message)) direct.limit(message);
      else {
        failed = true;
        setStatus(ctx, id, 'error');
        ctx.emit('session.error', { sid: id, code: e instanceof ProtoErr ? e.code : 'internal', message }, 'sessions');
      }
    });
    for (const r of [...live.pending.values()]) r({ allow: false });
    lives.delete(id);
    record(() => {
      if (!store.get(id)) return;
      if (!limited && !failed) setStatus(ctx, id, 'idle');
      // a turn that ended in an error or a limit was announced while it still kept its mode
      else if (live.fixedMode) emitUpdated(ctx, id);
    });
    settle();
  };
  return { live, sink, finish };
}
