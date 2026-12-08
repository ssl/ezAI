// The daemon's end of the socket to a session host. It keeps no session state: after a lost connection the owner reconnects and says from which event on it wants to hear.
import { connect, type Socket } from 'node:net';
import {
  type DaemonFrame,
  encodeFrame,
  FrameReader,
  type HelloFrame,
  type HelloOkFrame,
  HOST_PROTO,
  type HostFrame,
  isHelloOkLayer0,
  isHostFrame,
} from './protocol.ts';

export interface HostClientHandlers {
  /** Called before any frame that follows `hello.ok`, which may arrive in the same chunk of data. */
  greeted?(hello: HelloOkFrame): void;
  frame(frame: HostFrame): void;
  /** The connection ended (also after `close()`). */
  close?(): void;
  /** A line that is JSON but no frame of this protocol. */
  invalid?(value: unknown): void;
}

/** What a host answered to `hello`. Not `ok`: it speaks another protocol version and only understands `shutdown`. */
export type HelloAnswer = { ok: true; hello: HelloOkFrame } | { ok: false; proto: number; hostId: string; pid: number; turnOpen: boolean };

export class HostClient {
  private path: string;
  private handlers: HostClientHandlers;
  private socket: Socket | null = null;
  /** Set while `hello` waits: the next frame is its answer, and a connection that ends is the end of the wait. */
  private greeting: { answer(value: unknown): void; lost(): void } | null = null;
  /** The `connect` that is under way: another one, or `close`, takes its place. */
  private connecting: object | null = null;

  constructor(path: string, handlers: HostClientHandlers) {
    this.path = path;
    this.handlers = handlers;
  }

  get connected(): boolean {
    return this.socket !== null;
  }

  /** Connects, trying again until `timeoutMs` is over: a host that only started may not listen yet. */
  async connect(timeoutMs = 5000): Promise<void> {
    this.close();
    const mine = {};
    this.connecting = mine;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let socket: Socket | null = null;
      let failure: unknown;
      try {
        socket = await this.open();
      } catch (e) {
        failure = e;
      }
      if (this.connecting !== mine) {
        // closed meanwhile: the new connection has no owner
        socket?.destroy();
        throw new Error('the connection to the session host was closed while it was made');
      }
      if (socket) {
        this.connecting = null;
        this.socket = socket;
        return;
      }
      if (Date.now() >= deadline) {
        this.connecting = null;
        throw failure;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  private open(): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.path);
      const reader = new FrameReader(
        (value) => this.receive(socket, value),
        () => socket.destroy(),
      );
      socket.setEncoding('utf8');
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.off('error', reject);
        socket.on('error', () => {
          /* 'close' follows */
        });
        socket.on('data', (d: string | Buffer) => reader.push(typeof d === 'string' ? d : d.toString('utf8')));
        socket.on('close', () => {
          if (this.socket !== socket) return;
          this.socket = null;
          this.greeting?.lost();
          this.handlers.close?.();
        });
        resolve(socket);
      });
    });
  }

  private receive(socket: Socket, value: unknown): void {
    if (this.socket !== socket) return;
    if (this.greeting) this.greeting.answer(value);
    else if (isHostFrame(value)) this.handlers.frame(value);
    else this.handlers.invalid?.(value);
  }

  /** `acked` is the last event that was applied; the host sends every later one again. */
  hello(acked: number, rev: string, opts: { proto?: number; timeoutMs?: number } = {}): Promise<HelloAnswer> {
    const proto = opts.proto ?? HOST_PROTO;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.greeting = null;
        reject(new Error('the session host did not answer hello'));
      }, opts.timeoutMs ?? 5000);
      this.greeting = {
        answer: (value) => {
          this.greeting = null;
          clearTimeout(timer);
          // a host always answers in its own version: only when that is ours can the rest of the frame be relied on
          if (proto === HOST_PROTO && isHostFrame(value) && value.t === 'hello.ok' && value.proto === proto) {
            this.handlers.greeted?.(value);
            resolve({ ok: true, hello: value });
          } else if (isHelloOkLayer0(value))
            resolve({ ok: false, proto: value.proto, hostId: value.hostId, pid: value.pid, turnOpen: value.turnOpen });
          else reject(new Error('the session host answered hello with something else'));
        },
        // no answer will come: whoever waits must not sit out the timeout
        lost: () => {
          this.greeting = null;
          clearTimeout(timer);
          reject(new Error('the connection to the session host ended before it answered hello'));
        },
      };
      const frame: HelloFrame = { t: 'hello', proto, rev, acked };
      if (!this.send(frame)) {
        this.greeting = null;
        clearTimeout(timer);
        reject(new Error('not connected to the session host'));
      }
    });
  }

  /** False when there is no connection: the frame is gone, the owner decides what that means. */
  send(frame: DaemonFrame): boolean {
    if (!this.socket) return false;
    this.socket.write(encodeFrame(frame));
    return true;
  }

  /** Ends the connection; the host keeps running. */
  close(): void {
    this.connecting = null;
    const socket = this.socket;
    if (!socket) return;
    this.socket = null;
    socket.destroy();
    this.greeting?.lost();
    this.handlers.close?.();
  }
}
