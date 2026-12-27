// The daemon's side of the session tools (../../sessions/session-tools.ts): what one code session may see of the others and
// put into them. Every op acts for the session whose token the client signed in with, and for nothing else.
import type { MessageSource, SessionMessage, ToolAnswer, ToolSession } from '../../../../protocol/index.ts';
import { S } from '../../../../protocol/schema.ts';
import { type Client, ProtoErr } from '../../core/app.ts';
import { SESSION_TOOL_LIMITS as L, SESSION_TOOLS_SERVER, type SessionToolName } from '../../sessions/session-tools.ts';
import type { SessionRow } from '../../sessions/store.ts';
import { requestApproval } from './approvals.ts';
import type { SessionsCtx } from './context.ts';
import { deliverFromSession } from './lifecycle.ts';

/** The tool's text for one message part, tool calls and results cut short, images as placeholders. */
function partLine(p: SessionMessage['parts'][number]): string | null {
  const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}...` : s);
  switch (p.type) {
    case 'text':
      return p.text;
    case 'tool_use':
      return `[tool ${p.name}: ${cut(JSON.stringify(p.input ?? {}), 200)}]`;
    case 'tool_result':
      return `[${p.isError ? 'tool error' : 'tool result'}: ${cut(p.content, 300)}]${p.images?.length ? ' [image]' : ''}`;
    case 'image':
      return '[image]';
    case 'file':
      return `[file ${p.path}]`;
    case 'compaction':
      return '[conversation compacted]';
    default:
      return null;
  }
}

export function transcriptText(messages: SessionMessage[]): string {
  const blocks = messages.map((m) => {
    const who = m.role === 'user' ? (m.from ? `user (from session "${m.from.title}")` : 'user') : m.role;
    const lines = m.parts.flatMap((p) => (p.parentToolUseId ? [] : (partLine(p) ?? [])));
    return `--- ${who}, ${m.createdAt}\n${lines.join('\n')}`;
  });
  // the newest messages matter most: what does not fit is cut from the start
  let text = '';
  for (const b of blocks.reverse()) {
    if (text.length + b.length + 2 > L.readChars) {
      text = `[older messages left out]\n\n${text}`;
      break;
    }
    text = text ? `${b}\n\n${text}` : b;
  }
  return text || 'No messages.';
}

const id = S.str({ minLength: 1, maxLength: 64 });
/** A message in a session, and the end of the turn it started. */
interface Delivered {
  message: SessionMessage;
  done: Promise<void>;
}
const message = S.str({ minLength: 1, maxLength: L.message });

export function registerSessionTools(ctx: SessionsCtx): void {
  const { app, store, lives, profiles } = ctx;
  /** Messages for a busy session, in order; they start a turn each once it is idle. In memory: a restart drops them. */
  const queues = new Map<string, Array<{ text: string; from: MessageSource; started(d: Delivered | Error): void }>>();
  /** Busy sessions whose turn end is watched for their queue. */
  const watched = new Set<string>();
  /** Per sending session, when it last put messages in, for the rate limit. */
  const sent = new Map<string, number[]>();

  const deliver = (to: string, text: string, from: MessageSource): Delivered => {
    const message = deliverFromSession(ctx, to, text, from);
    return { message, done: lives.get(to)?.done ?? Promise.resolve() };
  };

  const pump = (to: string) => {
    const live = lives.get(to);
    if (live) {
      if (watched.has(to)) return;
      watched.add(to);
      void live.done.then(() =>
        setImmediate(() => {
          watched.delete(to);
          pump(to);
        }),
      );
      return;
    }
    const next = queues.get(to)?.shift();
    if (!queues.get(to)?.length) queues.delete(to);
    if (!next) return;
    try {
      next.started(deliver(to, next.text, next.from));
    } catch (e) {
      next.started(e instanceof Error ? e : new Error(String(e)));
    }
    if (queues.has(to)) pump(to);
  };

  /** Delivers now, or queues behind the running turn; `started` resolves once the message's turn began. */
  const enqueue = (to: string, text: string, from: MessageSource): { queued: boolean; started: Promise<Delivered> } => {
    const q = queues.get(to) ?? [];
    // delivered right away, an error (an update running, a deleted session) reaches the caller as the tool's error
    if (!lives.has(to) && !q.length) return { queued: false, started: Promise.resolve(deliver(to, text, from)) };
    if (q.length >= L.queue) throw new ProtoErr('conflict', `${q.length} messages already wait for that session`);
    const started = new Promise<Delivered>((resolve, reject) => {
      q.push({ text, from, started: (d) => (d instanceof Error ? reject(d) : resolve(d)) });
      queues.set(to, q);
    });
    started.catch(() => {});
    pump(to);
    return { queued: true, started };
  };

  /** The session the client acts for: a code session that exists. */
  const caller = (client: Client): SessionRow => {
    const sid = client.session;
    if (!sid) throw new ProtoErr('forbidden', 'only the session tools of a session may call this');
    const row = store.get(sid);
    if (row?.kind !== 'code') throw new ProtoErr('forbidden', 'the session of these tools is gone');
    return row;
  };
  /** Another session of this home that is not archived or hidden. */
  const target = (sid: string): SessionRow => {
    const row = store.get(sid);
    if (!row || row.archived || row.hidden) throw new ProtoErr('not_found', `no session ${sid}: list_sessions shows the ids`);
    return row;
  };
  const label = (profileId: string) => {
    try {
      return profiles.get(profileId).label;
    } catch {
      return profileId;
    }
  };

  /** The checks before a message goes out, then the user's approval unless the session runs in bypass. */
  async function mayMessage(from: SessionRow, to: SessionRow, tool: SessionToolName, text: string): Promise<void> {
    if (to.id === from.id) throw new ProtoErr('bad_request', 'a session cannot message itself');
    const live = lives.get(from.id);
    if (live?.from)
      throw new ProtoErr(
        'forbidden',
        'this turn was started by a message from another session, so it cannot message sessions itself: answer in your reply instead',
      );
    const mode = store.get(from.id)?.permissionMode ?? from.permissionMode;
    if (mode === 'plan') throw new ProtoErr('forbidden', 'plan mode: no messages to other sessions');
    const now = Date.now();
    const recent = (sent.get(from.id) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= L.perMinute) throw new ProtoErr('conflict', `at most ${L.perMinute} messages to other sessions a minute`);
    recent.push(now);
    sent.set(from.id, recent);
    if (mode === 'bypass') return;
    if (!live) throw new ProtoErr('forbidden', 'the session has no turn running in which to ask the user');
    const d = await requestApproval(
      ctx,
      from.id,
      live,
      {
        tool: `mcp__${SESSION_TOOLS_SERVER}__${tool}`,
        input: { id: to.id, session: to.title, message: text },
      },
      { own: true },
    );
    if (!d.allow) throw new ProtoErr('forbidden', 'the user declined');
  }

  const source = (row: SessionRow): MessageSource => ({ sid: row.id, title: row.title });

  app.op('sessionTools.list', {
    scope: 'session-tools',
    handler: (_p, { client }) => {
      const me = caller(client);
      const sessions = store
        .list()
        .filter((r) => !r.archived && !r.hidden)
        .map(
          (r): ToolSession => ({
            id: r.id,
            title: r.title,
            account: label(r.profileId),
            kind: r.kind,
            folder: r.cwd,
            status: r.status,
            ...(r.workers ? { workers: r.workers } : {}),
            ...(r.id === me.id ? { self: true } : {}),
          }),
        );
      return { sessions };
    },
  });

  app.op('sessionTools.read', {
    scope: 'session-tools',
    params: S.obj({ id, limit: S.optInt({ minimum: 1, maximum: L.readMax }) }),
    handler: (p: { id: string; limit?: number }, { client }) => {
      caller(client);
      const row = target(p.id);
      const page = store.messagePage(row.id, { limit: p.limit ?? L.readDefault });
      return { text: transcriptText(page?.messages ?? []) };
    },
  });

  app.op('sessionTools.send', {
    scope: 'session-tools',
    params: S.obj({ id, message }),
    audit: (p: { id: string }) => `session tools: send to session ${p.id}`,
    handler: async (p: { id: string; message: string }, { client }) => {
      const from = caller(client);
      const to = target(p.id);
      await mayMessage(from, to, 'send_to_session', p.message);
      return { queued: enqueue(to.id, p.message, source(from)).queued };
    },
  });

  app.op('sessionTools.ask', {
    scope: 'session-tools',
    params: S.obj({ id, message, timeoutSec: S.optInt({ minimum: 1, maximum: L.askMaxSec }) }),
    audit: (p: { id: string }) => `session tools: ask session ${p.id}`,
    handler: async (p: { id: string; message: string; timeoutSec?: number }, { client }): Promise<ToolAnswer> => {
      const from = caller(client);
      const to = target(p.id);
      await mayMessage(from, to, 'ask_session', p.message);
      const { started } = enqueue(to.id, p.message, source(from));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), (p.timeoutSec ?? L.askDefaultSec) * 1000);
      });
      // the asking turn may end first (stopped by the user): nobody waits for the answer then
      const gone = lives.get(from.id)?.done.then(() => null) ?? new Promise<null>(() => {});
      try {
        const asked = await Promise.race([started, late, gone]);
        if (!asked || (await Promise.race([asked.done.then(() => true), late, gone])) === null) return { answer: null, timedOut: true };
        return answerOf(to.id, asked.message.id);
      } finally {
        clearTimeout(timer);
      }
    },
  });

  /** The last text the session answered after message `mid`, and how its turn ended. */
  function answerOf(sid: string, mid: string): ToolAnswer {
    const after = store.messagesFrom(sid, mid) ?? [];
    const last = after
      .filter((m) => m.role === 'assistant')
      .map((m) =>
        m.parts
          .filter((x) => x.type === 'text' && !x.parentToolUseId)
          .map((x) => (x.type === 'text' ? x.text : ''))
          .join(''),
      )
      .filter((t) => t.trim())
      .at(-1);
    const status = store.get(sid)?.status;
    const error = status === 'error' ? 'the turn failed' : status === 'limit_reached' ? 'the account reached its usage limit' : undefined;
    return { answer: last ?? null, ...(error ? { error } : {}) };
  }

  app.bus.on('session.deleted', ({ id: sid }: { id: string }) => {
    for (const q of queues.get(sid) ?? []) q.started(new ProtoErr('not_found', 'the session was deleted'));
    queues.delete(sid);
    sent.delete(sid);
  });
}
