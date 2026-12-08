// The events a host still owes the daemon. What is left when the host exits goes into a spill file the daemon reads at its next start.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isRecord } from '../lib/guards.ts';
import { type EvFrame, encodeFrame, type HostEvent, isEvFrame, isSpillHeader, type SpillHeader } from './protocol.ts';

/** Beyond this the host stops the turn: a daemon that stays away must not make a host grow without end. */
const OUTBOX_CAP = 128 * 1024 * 1024;

export interface OutboxEntry {
  seq: number;
  /** The `ev` frame as it goes over the socket and into the spill file, newline included. */
  line: string;
}

export class Outbox {
  /** Unacked entries, numbered `acked + 1` up to `seq` without gaps. */
  private entries: OutboxEntry[] = [];
  private last = 0;
  private ackedTo = 0;
  private held = 0;
  private cap: number;

  constructor(cap = OUTBOX_CAP) {
    this.cap = cap;
  }

  get seq(): number {
    return this.last;
  }
  get acked(): number {
    return this.ackedTo;
  }
  get size(): number {
    return this.entries.length;
  }
  /** Size of what waits for an ack, in UTF-16 code units of JSON. */
  get bytes(): number {
    return this.held;
  }
  get full(): boolean {
    return this.held > this.cap;
  }

  push(ev: HostEvent): number {
    const seq = ++this.last;
    const frame: EvFrame = { t: 'ev', seq, ev };
    const line = encodeFrame(frame);
    this.entries.push({ seq, line });
    this.held += line.length;
    return seq;
  }

  /** Forgets everything up to `seq`. An ack for an event that was never made is from another host's life: ignored. */
  ack(seq: number): void {
    if (seq <= this.ackedTo || seq > this.last) return;
    const gone = this.entries.splice(0, seq - this.ackedTo);
    for (const e of gone) this.held -= e.line.length;
    this.ackedTo = seq;
  }

  get(seq: number): OutboxEntry | undefined {
    return this.entries[seq - this.ackedTo - 1];
  }

  after(seq: number): OutboxEntry[] {
    return this.entries.slice(Math.max(0, seq - this.ackedTo));
  }

  /** Writes the unacked events to `file` (header line first). False when there was nothing to write. */
  spill(file: string, head: Omit<SpillHeader, 't' | 'seq'>): boolean {
    if (this.entries.length === 0) return false;
    const header: SpillHeader = { t: 'spill', ...head, seq: this.last };
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // whole or not at all: the daemon must never read half a file
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, encodeFrame(header) + this.entries.map((e) => e.line).join(''), { mode: 0o600 });
    renameSync(tmp, file);
    return true;
  }
}

export interface Spill {
  header: SpillHeader;
  /** In order of seq. A line that is damaged ends the list: nothing after a gap may be applied. */
  events: EvFrame[];
}

/** Reads a spill file. Null when there is none or it does not start with a header. */
export function readSpill(file: string): Spill | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const lines = text.split('\n').filter((l) => l.trim());
  const header = parse(lines[0]);
  if (!isSpillHeader(header)) return null;
  const events: EvFrame[] = [];
  for (const line of lines.slice(1)) {
    const frame = parse(line);
    const previous = events.at(-1);
    if (!isEvFrame(frame) || (previous && frame.seq !== previous.seq + 1)) break;
    events.push(frame);
  }
  return { header, events };
}

function parse(line: string | undefined): unknown {
  if (line === undefined) return null;
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}
