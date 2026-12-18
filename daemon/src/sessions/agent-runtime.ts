// Shared lifecycle for agent CLIs that speak JSON-RPC: one process per session, kept warm between turns.

import { randomUUID } from 'node:crypto';
import type { ImageData, MessagePart, PermissionMode } from '../../../protocol/index.ts';
import { processIdleMs } from './claude-runtime.ts';
import { memoryKey, type Runtime, type TurnInput, type TurnSink } from './runtime.ts';

export interface AgentConnection {
  readonly closed: boolean;
  turn(input: TurnInput, sink: TurnSink, signal: AbortSignal): Promise<void>;
  interrupt(): void;
  /** Absent when a mode change can only take effect at the next turn. Also called between turns and before the first one. */
  configure?(c: { permissionMode?: PermissionMode }): void;
  /** Takes a message typed during the running turn into that turn; false when there is none or the agent cannot, so it waits. */
  steer?(prompt: string, images?: ImageData[]): Promise<boolean>;
  close(): void;
}

/** The assistant text of a running turn that has streamed to the client but is not stored as a message yet. */
export class TurnBuffer {
  private sink: TurnSink;
  private segment = randomUUID();
  private text = '';
  private thinking = '';

  constructor(sink: TurnSink) {
    this.sink = sink;
  }

  append(part: 'text' | 'thinking', chunk: string): void {
    if (part === 'text') this.text += chunk;
    else this.thinking += chunk;
    this.sink.delta(this.segment, part, chunk);
  }

  /** The agent sent the whole text of this segment: it replaces what streamed. */
  setText(text: string): void {
    this.text = text;
  }

  /** Emits the buffered text as one message and starts the next segment. */
  flush(model?: string): void {
    const parts: MessagePart[] = [];
    if (this.thinking) parts.push({ type: 'thinking', text: this.thinking });
    if (this.text) parts.push({ type: 'text', text: this.text });
    if (parts.length) this.sink.message(parts, model, this.segment);
    this.segment = randomUUID();
    this.text = '';
    this.thinking = '';
  }
}

interface Slot {
  key: string;
  conn: AgentConnection;
  idle: ReturnType<typeof setTimeout> | null;
}

export class AgentRuntime implements Runtime {
  private slots = new Map<string, Slot>();
  /** A mode set while a session's process was still starting, passed on once it is up. */
  private launching = new Map<string, { permissionMode?: PermissionMode }>();
  private connect: (input: TurnInput, sink: TurnSink) => Promise<AgentConnection>;

  constructor(connect: (input: TurnInput, sink: TurnSink) => Promise<AgentConnection>) {
    this.connect = connect;
  }

  async run(input: TurnInput, sink: TurnSink, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    // a new memory text restarts the agent, which hands it over again when it resumes the thread
    const key = JSON.stringify([
      input.profileId,
      input.cwd,
      input.configDir,
      input.effort,
      input.credentialVersion ?? 0,
      memoryKey(input.memory),
      input.mcpKey ?? null,
      input.skills ?? null,
      // the thread takes its compaction settings when it starts or resumes; a window the engine reported after the first turn
      // waits for the next process, or every session would start twice
      input.compact ? [input.compact.auto, input.compact.percent] : null,
    ]);
    let slot = this.slots.get(input.sid);
    if (slot && (slot.key !== key || slot.conn.closed)) {
      this.close(input.sid);
      slot = undefined;
    }
    if (!slot) {
      const late: { permissionMode?: PermissionMode } = {};
      this.launching.set(input.sid, late);
      let conn: AgentConnection;
      try {
        conn = await this.connect(input, sink);
      } finally {
        if (this.launching.get(input.sid) === late) this.launching.delete(input.sid);
      }
      if (signal.aborted) {
        conn.close();
        return;
      }
      if (late.permissionMode) conn.configure?.(late);
      slot = { key, conn, idle: null };
      this.slots.set(input.sid, slot);
      const mine = slot;
      input.host?.process({
        stopTask: async () => {},
        close: () => {
          if (this.slots.get(input.sid) === mine) this.close(input.sid);
        },
      });
    }
    if (slot.idle) {
      clearTimeout(slot.idle);
      slot.idle = null;
    }

    const current = slot;
    let giveUp: ReturnType<typeof setTimeout> | null = null;
    let stopped: () => void = () => {};
    const gaveUp = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    const onAbort = () => {
      current.conn.interrupt();
      giveUp = setTimeout(() => {
        this.close(input.sid);
        stopped();
      }, 5000);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([current.conn.turn(input, sink, signal), gaveUp]);
    } catch (e) {
      this.close(input.sid);
      if (!signal.aborted) throw e;
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (giveUp) clearTimeout(giveUp);
    }

    if (!input.host) {
      this.close(input.sid);
      return;
    } // one-shot use (handover, limit refresh)
    if (this.slots.get(input.sid) === current) {
      current.idle = setTimeout(() => this.close(input.sid), processIdleMs());
      current.idle.unref?.();
    }
  }

  async configure(sid: string, c: { model?: string; permissionMode?: PermissionMode }): Promise<void> {
    const late = this.launching.get(sid);
    if (late && c.permissionMode) late.permissionMode = c.permissionMode;
    this.slots.get(sid)?.conn.configure?.(c);
  }

  /** A message for the running turn of `sid`; false sends the client back to waiting for the turn to end. */
  async inject(sid: string, prompt: string, images?: ImageData[]): Promise<boolean> {
    return (await this.slots.get(sid)?.conn.steer?.(prompt, images)) ?? false;
  }

  close(sid: string): void {
    const slot = this.slots.get(sid);
    if (!slot) return;
    this.slots.delete(sid);
    if (slot.idle) clearTimeout(slot.idle);
    slot.conn.close();
  }

  closeAll(): void {
    for (const sid of [...this.slots.keys()]) this.close(sid);
  }
}
