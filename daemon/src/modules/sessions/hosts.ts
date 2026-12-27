// Starts the session hosts, finds them again after a restart and delivers each of their events exactly once: an event is applied and counted (session_hosts.seq) in one transaction.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ProtoErr, type StopMode } from '../../core/app.ts';
import { ezaiHome } from '../../core/config.ts';
import { rows } from '../../core/db.ts';
import { HostClient } from '../../host/client.ts';
import { readSpill } from '../../host/outbox.ts';
import {
  type CallFrame,
  type CallMethod,
  type CallParams,
  type CallResults,
  callResultGuards,
  type DaemonFrame,
  type DeltaFrame,
  type HelloOkFrame,
  HOST_PROTO,
  type HostEvent,
  type HostFrame,
  type ReqFrame,
  spillPathFor,
} from '../../host/protocol.ts';
import { errText } from '../../lib/errors.ts';
import { yielding, yieldPid } from '../../lib/priority.ts';
import { type Engine, engineOf } from '../../lib/providers.ts';
import { type HostLinks, RemoteRuntime } from '../../sessions/remote-runtime.ts';
import { mustGet, type SessionsCtx } from './context.ts';
import { recoverInterrupted } from './lifecycle.ts';
import { hostFor } from './process-host.ts';
import { sessionMcp } from './session-mcp.ts';
import { beginTurn } from './turns.ts';

/** `event` runs inside the transaction that counts the event. */
export interface HostHandler {
  event(sid: string, ev: HostEvent): void;
  delta(sid: string, frame: DeltaFrame): void;
  request(sid: string, frame: ReqFrame): void;
  /** A host from before this daemon had a turn open: called before it is asked what happened since. */
  adopt(sid: string): void;
  connected(sid: string, hello: HelloOkFrame, boot: boolean): void;
  caughtUp(sid: string): void;
  /** The host is gone for good; what it left behind has been applied. */
  gone(sid: string): void;
  halt(mode: StopMode): void;
  forget(sid: string): void;
}

export interface HostRegistry extends HostLinks {
  /**
   * Connects to the hosts an earlier daemon left and applies what they did meanwhile. `late`: sessions whose host has
   * not told everything yet. `cut`: sessions whose turn was stopped along with a host that is not wanted any more.
   */
  reattach(): Promise<{ late: string[]; cut: string[] }>;
  /** The session is deleted: stops its host. */
  remove(sid: string): Promise<void>;
  /** The daemon restarts: lets go of every host without telling it anything. */
  detachAll(): void;
  /** The daemon stops for good: stops every host and applies what they still say. */
  stopAll(): Promise<void>;
}

interface HostRow {
  session_id: string;
  host_id: string;
  pid: number;
  socket: string;
  proto: number;
  rev: string;
  engine: string;
  seq: number;
  turn_open: number;
}

interface Link {
  sid: string;
  engine: string;
  rev: string;
  pid: number;
  socket: string;
  /** '' until the host has said hello. */
  hostId: string;
  /** The last event that was applied. */
  seq: number;
  /** The host's last event at the last hello: up to there it is backlog. */
  target: number;
  caughtUp: boolean;
  /** An earlier daemon started this host and it has not said hello to this one yet. */
  boot: boolean;
  /** Its going is expected: nobody tries to reach it again. */
  retiring: boolean;
  /** An ack waits to be sent. */
  acking: boolean;
  /** The event that could not be applied, and how often. */
  bad: { seq: number; times: number } | null;
  client: HostClient;
  calls: Map<number, { settle(result: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>;
}

const SPAWN_MS = 10_000;
/** How long a host that is alive gets to answer again before it counts as stuck. */
const RECONNECT_MS = 8000;
const BOOT_CONNECT_MS = 1500;
const BOOT_HELLO_MS = 3000;
const BOOT_BACKLOG_MS = 3000;
const CALL_MS = 30_000;
/** A host that is told to stop interrupts its turn (2 s at most) and hands over its last events (1.5 s at most). */
const STOP_MS = 5000;
const STOP_IDLE_MS = 3000;
/** sun_path holds 104 bytes on macOS, the terminating zero included. */
const MAX_SOCKET_PATH = 103;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const short = (text: string, n: number) => createHash('sha256').update(text).digest('hex').slice(0, n);

/** The folders a host socket of this home can be in: the home itself, or a private folder in a temp dir when the path would get too long. */
export function hostSocketDirs(home: string, tmp = tmpdir()): string[] {
  return [join(home, 'hosts'), join(tmp, `ezh-${short(home, 8)}`), join('/tmp', `ezh-${short(home, 8)}`)];
}

/** `token` makes every host's path its own, so what an earlier host left there is never taken for the new one's. */
export function hostSocketPath(home: string, sid: string, token: string, tmp = tmpdir()): string {
  const name = `${short(sid, 10)}-${token}.sock`;
  for (const dir of hostSocketDirs(home, tmp)) {
    const path = join(dir, name);
    if (Buffer.byteLength(path) <= MAX_SOCKET_PATH) return path;
  }
  throw new Error('no folder with a path short enough for a unix socket');
}

/** Makes the folder, for this user only: an account's credentials go over the sockets in it. */
function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())) throw new Error(`${dir} is not a folder of this user`);
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e instanceof Error && 'code' in e && e.code === 'EPERM';
  }
}

async function untilDead(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (alive(pid)) {
    if (Date.now() >= deadline) return false;
    await sleep(25);
  }
  return true;
}

/** True when the process `pid` was started with this socket path: a pid alone may have gone to another process since. */
function ownsSocket(pid: number, socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('ps', ['-ww', '-o', 'command=', '-p', String(pid)], (err, stdout) => resolve(!err && stdout.includes(socket)));
  });
}

function createHostRegistry(ctx: SessionsCtx, handler: HostHandler, enabled: boolean): HostRegistry {
  const { app } = ctx;
  const db = app.db;
  const rev = app.rev ?? 'unknown';
  const links = new Map<string, Link>();
  /** Per session, the end of the chain of steps that start, reach or clear away its host: one at a time. */
  const queues = new Map<string, Promise<void>>();
  let nextCall = 1;
  /** The daemon lets go of the hosts or stops them: no new ones, and (detached) not a word to the ones there are. */
  let closing = false;
  let detached = false;

  function serialize<T>(sid: string, step: () => Promise<T>): Promise<T> {
    const out = (queues.get(sid) ?? Promise.resolve()).then(step);
    const tail = out.then(
      () => {},
      () => {},
    );
    queues.set(sid, tail);
    void tail.then(() => {
      if (queues.get(sid) === tail) queues.delete(sid);
    });
    return out;
  }

  // events
  /** Applies one event and counts it, both or neither. False when that failed: the event has to come again. */
  function apply(link: Link, seq: number, ev: HostEvent): boolean {
    // an event that fails every time must not hold up the ones behind it for ever
    const skip = link.bad?.seq === seq && link.bad.times >= 2;
    try {
      ctx.atomic(() => {
        if (!skip) handler.event(link.sid, ev);
        const open = ev.t === 'turn.begin' ? 1 : ev.t === 'turn.end' ? 0 : null;
        db.prepare('UPDATE session_hosts SET seq = ?, turn_open = COALESCE(?, turn_open) WHERE session_id = ?').run(seq, open, link.sid);
      });
    } catch (e) {
      link.bad = { seq, times: (link.bad?.seq === seq ? link.bad.times : 0) + 1 };
      app.log.warn('could not apply an event of a session host', { session: link.sid, event: ev.t, error: errText(e) });
      return false;
    }
    if (skip) app.log.error('skipped an event of a session host that could not be applied', { session: link.sid, event: ev.t });
    link.seq = seq;
    link.bad = null;
    return true;
  }

  function ack(link: Link): void {
    if (link.acking) return;
    link.acking = true;
    setImmediate(() => {
      link.acking = false;
      if (!detached) link.client.send({ t: 'ack', seq: link.seq });
    });
  }

  function checkCaughtUp(link: Link): void {
    if (link.caughtUp || link.seq < link.target) return;
    link.caughtUp = true;
    handler.caughtUp(link.sid);
  }

  function greeted(link: Link, hello: HelloOkFrame): void {
    if (link.hostId && link.hostId !== hello.hostId)
      app.log.warn('a session host answers under another id than before', { session: link.sid });
    link.hostId = hello.hostId;
    link.engine = hello.engine;
    link.rev = hello.rev;
    link.pid = hello.pid;
    link.target = hello.seq;
    link.caughtUp = false;
    db.prepare('UPDATE session_hosts SET host_id = ?, pid = ?, rev = ?, engine = ?, proto = ? WHERE session_id = ?').run(
      hello.hostId,
      hello.pid,
      hello.rev,
      hello.engine,
      hello.proto,
      link.sid,
    );
    const boot = link.boot;
    link.boot = false;
    handler.connected(link.sid, hello, boot);
    checkCaughtUp(link);
  }

  function onFrame(link: Link, frame: HostFrame): void {
    if (detached) return;
    switch (frame.t) {
      case 'ev':
        if (frame.seq <= link.seq) return;
        // a hole, or an event that could not be applied: asking again from the last applied one puts it right
        if (frame.seq !== link.seq + 1 || !apply(link, frame.seq, frame.ev)) {
          link.client.close();
          return;
        }
        ack(link);
        checkCaughtUp(link);
        return;
      case 'delta':
        handler.delta(link.sid, frame);
        return;
      case 'req':
        handler.request(link.sid, frame);
        return;
      case 'res': {
        const call = link.calls.get(frame.id);
        if (!call) return;
        link.calls.delete(frame.id);
        clearTimeout(call.timer);
        if (frame.ok) call.settle(frame.result);
        else call.reject(new ProtoErr(frame.error.code ?? 'internal', frame.error.message));
        return;
      }
      case 'hello.ok':
        return;
    }
  }

  function onClose(link: Link): void {
    for (const call of link.calls.values()) {
      clearTimeout(call.timer);
      call.reject(new ProtoErr('unavailable', 'the connection to the session host was lost'));
    }
    link.calls.clear();
    if (closing || link.retiring || links.get(link.sid) !== link) return;
    void serialize(link.sid, () => recover(link)).catch((e: unknown) => {
      app.log.warn('could not clear away a session host', { session: link.sid, error: errText(e) });
    });
  }

  function makeLink(init: Pick<Link, 'sid' | 'engine' | 'rev' | 'pid' | 'socket' | 'hostId' | 'seq' | 'boot'>): Link {
    const link: Link = {
      ...init,
      target: init.seq,
      caughtUp: false,
      retiring: false,
      acking: false,
      bad: null,
      calls: new Map(),
      client: new HostClient(init.socket, {
        greeted: (hello) => greeted(link, hello),
        frame: (frame) => onFrame(link, frame),
        close: () => onClose(link),
      }),
    };
    return link;
  }

  // coming and going
  /** The connection is gone: gets it back when the host is still there, clears the host away when it is not. */
  async function recover(link: Link): Promise<void> {
    if (links.get(link.sid) !== link || link.client.connected || closing) return;
    const deadline = Date.now() + RECONNECT_MS;
    while (alive(link.pid) && Date.now() < deadline && !closing) {
      try {
        await link.client.connect(0);
        if ((await link.client.hello(link.seq, rev, { timeoutMs: 2000 })).ok) return;
        break;
      } catch {
        await sleep(100);
      }
    }
    if (!closing) await bury(link);
  }

  /** Applies the events a host left in its spill file when it stopped. */
  function ingestSpill(link: Link): void {
    const spill = readSpill(spillPathFor(link.socket));
    if (!spill) return;
    const head = spill.header;
    if (head.proto !== HOST_PROTO || head.sid !== link.sid || (link.hostId && head.hostId !== link.hostId)) {
      app.log.warn('left a spill file of a session host unread: it is not from the host that was expected', { session: link.sid });
      return;
    }
    for (const frame of spill.events) {
      if (frame.seq <= link.seq) continue;
      if (frame.seq !== link.seq + 1) break;
      // the third attempt skips the event (see apply)
      for (let tries = 0; tries < 3 && !apply(link, frame.seq, frame.ev); tries++);
    }
  }

  function removeFiles(socket: string): void {
    const spill = spillPathFor(socket);
    for (const file of [socket, spill, `${spill}.tmp`]) rmSync(file, { force: true });
  }

  /** The host is gone, or has to be: makes sure of it, takes in what it left, and forgets it. */
  async function bury(link: Link): Promise<void> {
    link.retiring = true;
    link.client.close();
    if (alive(link.pid) && (await ownsSocket(link.pid, link.socket))) {
      try {
        process.kill(link.pid, 'SIGKILL');
      } catch {
        /* gone meanwhile */
      }
      await untilDead(link.pid, 1000);
    }
    ingestSpill(link);
    removeFiles(link.socket);
    db.prepare('DELETE FROM session_hosts WHERE session_id = ? AND socket = ?').run(link.sid, link.socket);
    if (links.get(link.sid) === link) links.delete(link.sid);
    handler.gone(link.sid);
  }

  /** Tells the host to stop. True when it is gone; false when it was only asked to go once idle and is still busy. */
  async function retire(link: Link, when: 'idle' | 'now'): Promise<boolean> {
    link.retiring = true;
    const told = link.client.send({ t: 'shutdown', when });
    const dead = told && (await untilDead(link.pid, when === 'idle' ? STOP_IDLE_MS : STOP_MS));
    if (!dead && when === 'idle' && link.client.connected) {
      // it has work after all and goes when that is done; until then it is the session's host
      link.retiring = false;
      return false;
    }
    await bury(link);
    return true;
  }

  async function start(sid: string, engine: Engine): Promise<void> {
    const entry = app.sessionHosts?.entry;
    if (!entry) throw new ProtoErr('internal', 'session hosts are switched off');
    const socket = hostSocketPath(ezaiHome(), sid, randomBytes(3).toString('hex'));
    privateDir(dirname(socket));
    const logDir = join(ezaiHome(), 'logs', 'hosts');
    mkdirSync(logDir, { recursive: true, mode: 0o700 });
    const out = openSync(join(logDir, `${sid}.log`), 'a', 0o600);
    let exited = false;
    let pid: number | undefined;
    try {
      // detached, and with nothing of the daemon's left open: it has to outlive this process
      const run = yielding(process.execPath, [entry, '--sid', sid, '--engine', engine, '--socket', socket, '--rev', rev]);
      const child = spawn(run.cmd, run.args, {
        detached: true,
        stdio: ['ignore', out, out],
      });
      child.once('exit', () => {
        exited = true;
      });
      child.once('error', () => {
        exited = true;
      });
      child.unref();
      pid = child.pid;
      yieldPid(pid);
    } finally {
      closeSync(out);
    }
    if (pid === undefined) throw new ProtoErr('unavailable', 'could not start the session host');
    db.prepare(
      `INSERT OR REPLACE INTO session_hosts (session_id, host_id, pid, socket, proto, rev, engine, seq, turn_open, started_at)
       VALUES (?, '', ?, ?, ?, ?, ?, 0, 0, ?)`,
    ).run(sid, pid, socket, HOST_PROTO, rev, engine, new Date().toISOString());
    const link = makeLink({ sid, engine, rev, pid, socket, hostId: '', seq: 0, boot: false });
    links.set(sid, link);
    const deadline = Date.now() + SPAWN_MS;
    try {
      for (;;) {
        try {
          await link.client.connect(0);
          break;
        } catch (e) {
          if (exited || closing || Date.now() >= deadline) throw e;
          await sleep(25);
        }
      }
      if (!(await link.client.hello(0, rev)).ok) throw new Error('it speaks another protocol version');
    } catch (e) {
      // nothing of the session ran in it yet: cleared away without a word to the session
      link.retiring = true;
      link.client.close();
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* it never ran, or is gone already */
      }
      removeFiles(socket);
      db.prepare('DELETE FROM session_hosts WHERE session_id = ? AND socket = ?').run(sid, socket);
      if (links.get(sid) === link) links.delete(sid);
      throw new ProtoErr('unavailable', `the session host did not start: ${errText(e)}`);
    }
  }

  async function reattachOne(row: HostRow, cut: string[]): Promise<void> {
    const sid = row.session_id;
    const link = makeLink({
      sid,
      engine: row.engine,
      rev: row.rev,
      pid: row.pid,
      socket: row.socket,
      hostId: row.host_id,
      seq: row.seq,
      boot: true,
    });
    links.set(sid, link);
    if (row.turn_open) handler.adopt(sid);
    if (alive(row.pid)) {
      try {
        await link.client.connect(BOOT_CONNECT_MS);
        const answer = await link.client.hello(row.seq, rev, { timeoutMs: BOOT_HELLO_MS });
        if (answer.ok) {
          const deadline = Date.now() + BOOT_BACKLOG_MS;
          while (!link.caughtUp && link.client.connected && Date.now() < deadline) await sleep(10);
          if (enabled) return;
          // sessions run inside the daemon: the host stops, and a turn it was in the middle of is continued there
          if (answer.hello.turnOpen) cut.push(sid);
          await retire(link, 'now');
          return;
        }
        // another protocol version: all it can be told is to stop, and what it did since cannot be read
        if (answer.turnOpen) handler.adopt(sid);
        await retire(link, 'now');
        return;
      } catch {
        /* not reachable: cleared away like one that is gone */
      }
    }
    await bury(link);
  }

  /** Clears away what no host of this daemon owns: sockets of hosts nobody knows, spill files nobody will read. */
  async function sweep(): Promise<void> {
    const known = new Set(rows<{ socket: string }>(db, 'SELECT socket FROM session_hosts').map((r) => r.socket));
    for (const dir of hostSocketDirs(ezaiHome())) {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        const file = join(dir, name);
        if (name.endsWith('.sock')) {
          if (known.has(file)) continue;
          const client = new HostClient(file, { frame: () => {} });
          try {
            await client.connect(0);
            client.send({ t: 'shutdown', when: 'now' });
            // long enough for the frame to be on its way
            await sleep(50);
            client.close();
          } catch {
            rmSync(file, { force: true });
          }
        } else if (/\.outbox\.ndjson(\.tmp)?$/.test(name)) {
          if (!known.has(`${file.replace(/\.outbox\.ndjson(\.tmp)?$/, '')}.sock`)) rmSync(file, { force: true });
        }
      }
    }
  }

  return {
    ensure(sid, engine, idle) {
      return serialize(sid, async () => {
        if (closing) throw new ProtoErr('unavailable', 'ezAI is stopping');
        let link = links.get(sid);
        if (link && !link.client.connected) {
          await recover(link);
          link = links.get(sid);
        }
        // a host runs one engine; one of an older version is replaced as soon as nothing runs in it
        if (link && link.engine !== engine) {
          await retire(link, 'now');
          link = undefined;
        } else if (link && link.rev !== rev && idle && (await retire(link, 'idle'))) link = undefined;
        if (!link) await start(sid, engine);
      });
    },
    send(sid, frame: DaemonFrame) {
      return !detached && (links.get(sid)?.client.send(frame) ?? false);
    },
    call<M extends CallMethod>(sid: string, method: M, params: CallParams[M]): Promise<CallResults[M]> {
      return new Promise((resolve, reject) => {
        const link = links.get(sid);
        const id = nextCall++;
        const frame = { t: 'call', id, method, params } as CallFrame;
        if (!link || detached || !link.client.send(frame)) return reject(new ProtoErr('unavailable', 'the session host cannot be reached'));
        const guard = callResultGuards[method];
        link.calls.set(id, {
          settle: (result) =>
            guard(result) ? resolve(result) : reject(new ProtoErr('internal', `the session host answered ${method} with something else`)),
          reject,
          timer: setTimeout(() => {
            link.calls.delete(id);
            reject(new ProtoErr('unavailable', `the session host did not answer ${method}`));
          }, CALL_MS),
        });
      });
    },
    has: (sid) => links.has(sid),
    async reattach() {
      const cut: string[] = [];
      const found = rows<HostRow>(db, 'SELECT * FROM session_hosts');
      await Promise.all(
        found.map((row) =>
          serialize(row.session_id, () => reattachOne(row, cut)).catch((e: unknown) => {
            app.log.warn('could not pick up a session host', { session: row.session_id, error: errText(e) });
          }),
        ),
      );
      try {
        await sweep();
      } catch (e) {
        app.log.warn('could not clear away old session host files', { error: errText(e) });
      }
      return { late: [...links.values()].filter((l) => !l.caughtUp).map((l) => l.sid), cut };
    },
    remove(sid) {
      return serialize(sid, async () => {
        const link = links.get(sid);
        if (link) await retire(link, 'now');
        handler.forget(sid);
        rmSync(join(ezaiHome(), 'logs', 'hosts', `${sid}.log`), { force: true });
      });
    },
    detachAll() {
      closing = true;
      detached = true;
      handler.halt('detach');
      for (const link of links.values()) {
        link.retiring = true;
        link.client.close();
      }
      links.clear();
    },
    async stopAll() {
      closing = true;
      handler.halt('stop');
      await Promise.all(
        [...links.values()].map((link) =>
          serialize(link.sid, () => retire(link, 'now')).catch((e: unknown) => {
            app.log.warn('could not stop a session host', { session: link.sid, error: errText(e) });
          }),
        ),
      );
    },
  };
}

/** Sets `ctx.hosts`, and `ctx.remote` when code sessions run in hosts. Returns what the module does once every other module is there. */
export function wireSessionHosts(ctx: SessionsCtx): () => Promise<void> {
  const { app, store, lives, profiles } = ctx;
  const enabled = app.sessionHosts !== null;
  /** Sessions whose host still tells what happened while no daemon ran: whether their turn was cut off shows after that. */
  const late = new Set<string>();

  /** Continues the session's turn when its status says one runs and none does. */
  const recoverIfCut = (sid: string) => {
    const status = store.get(sid)?.status;
    if ((status === 'running' || status === 'waiting_approval') && !lives.has(sid)) recoverInterrupted(ctx, sid);
  };

  const remote = new RemoteRuntime({
    links: {
      ensure: (sid, engine, idle) => registry.ensure(sid, engine, idle),
      send: (sid, frame) => registry.send(sid, frame),
      call: (sid, method, params) => registry.call(sid, method, params),
      has: (sid) => registry.has(sid),
    },
    engine: (sid) => engineOf(profiles.get(mustGet(ctx, sid).profileId)),
    sessionHost: (sid) => hostFor(ctx, sid),
    env: (sid) => {
      const row = mustGet(ctx, sid);
      return profiles.envFor(row.profileId, { model: row.model });
    },
    mcp: async (sid) => {
      const row = mustGet(ctx, sid);
      return row.kind === 'code' ? sessionMcp(ctx, row).servers() : [];
    },
    browserTool: (sid, name, args) => app.service('browser').callTool(sid, name, args),
    computerTool: (sid, name, args) => app.service('computer').callTool(sid, name, args),
    imageTool: (sid, name, args) => app.service('images').callTool(sid, name, args),
    settle: (sid, err) => lives.get(sid)?.finish(err),
    resume: (sid) => {
      if (ctx.stopping || lives.has(sid) || !store.get(sid)) return null;
      const begun = beginTurn(ctx, sid, { resume: true });
      return { sink: begun.sink, signal: begun.live.ctl.signal, end: begun.finish };
    },
    interrupted: (sid) => recoverInterrupted(ctx, sid),
    tasksRunning: (sid) => [...(ctx.tasks.get(sid)?.values() ?? [])].some((t) => t.status === 'running' || t.status === 'pending'),
    settled: (sid) => {
      if (late.delete(sid)) recoverIfCut(sid);
    },
    warn: (msg, extra) => app.log.warn(msg, extra),
  });
  const registry = createHostRegistry(ctx, remote, enabled);
  ctx.hosts = registry;
  ctx.remote = enabled ? remote : null;

  return async () => {
    const found = await registry.reattach();
    for (const sid of found.late) late.add(sid);
    // a turn that ran inside the previous daemon, or in a host that is gone, is continued; `cut` ones ended with their host
    for (const sid of found.cut) if (!lives.has(sid)) recoverInterrupted(ctx, sid);
    for (const sid of store.unfinished()) if (!late.has(sid)) recoverIfCut(sid);
  };
}
