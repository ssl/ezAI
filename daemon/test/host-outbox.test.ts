import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { Outbox, readSpill } from '../src/host/outbox.ts';
import type { HostEvent } from '../src/host/protocol.ts';

const dir = mkdtempSync(join(tmpdir(), 'ezai-outbox-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const text = (s: string): HostEvent => ({ t: 'message', parts: [{ type: 'text', text: s }] });
const head = { proto: 1, hostId: 'h1', sid: 's1', engine: 'claude-code' as const };

test('events are numbered from 1 and stay until they are acked', () => {
  const box = new Outbox();
  assert.equal(box.seq, 0);
  assert.deepEqual([box.push(text('a')), box.push(text('b')), box.push(text('c'))], [1, 2, 3]);
  assert.equal(box.size, 3);
  assert.deepEqual(
    box.after(0).map((e) => e.seq),
    [1, 2, 3],
  );
  assert.deepEqual(
    box.after(2).map((e) => e.seq),
    [3],
  );
  assert.deepEqual(box.after(3), []);
  assert.equal(box.get(2)?.line, `${JSON.stringify({ t: 'ev', seq: 2, ev: text('b') })}\n`);

  box.ack(2);
  assert.equal(box.acked, 2);
  assert.equal(box.size, 1);
  assert.equal(box.get(2), undefined);
  assert.equal(box.get(3)?.seq, 3);
  // asking for what is gone gives what is left: nothing twice, nothing invented
  assert.deepEqual(
    box.after(0).map((e) => e.seq),
    [3],
  );
  assert.equal(box.push(text('d')), 4);
  assert.deepEqual(
    box.after(3).map((e) => e.seq),
    [4],
  );
});

test('an ack that is old, repeated or for an event that was never made changes nothing', () => {
  const box = new Outbox();
  box.push(text('a'));
  box.push(text('b'));
  box.ack(1);
  box.ack(1);
  box.ack(0);
  assert.equal(box.size, 1);
  box.ack(7);
  assert.equal(box.acked, 1);
  assert.equal(box.size, 1);
  box.ack(2);
  assert.equal(box.size, 0);
  assert.equal(box.bytes, 0);
});

test('the size of what waits is counted, and over the cap the outbox is full', () => {
  const box = new Outbox(200);
  box.push(text('x'.repeat(50)));
  assert.equal(box.full, false);
  assert.equal(box.bytes, box.get(1)?.line.length);
  box.push(text('y'.repeat(200)));
  assert.equal(box.full, true);
  box.ack(2);
  assert.equal(box.full, false);
});

test('spill writes the unacked events behind a header, and readSpill gives them back', () => {
  const file = join(dir, 'sub', 'a.outbox.ndjson');
  const box = new Outbox();
  box.push({ t: 'turn.begin', auto: false });
  box.push(text('kept'));
  box.push({ t: 'turn.end', error: { code: 'internal', message: 'boom' } });
  box.ack(1);
  assert.equal(box.spill(file, head), true);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const spill = readSpill(file);
  assert.deepEqual(spill?.header, { t: 'spill', ...head, seq: 3 });
  assert.deepEqual(spill?.events, [
    { t: 'ev', seq: 2, ev: text('kept') },
    { t: 'ev', seq: 3, ev: { t: 'turn.end', error: { code: 'internal', message: 'boom' } } },
  ]);
});

test('nothing unacked: no spill file', () => {
  const file = join(dir, 'none.outbox.ndjson');
  const box = new Outbox();
  box.push(text('a'));
  box.ack(1);
  assert.equal(box.spill(file, head), false);
  assert.equal(readSpill(file), null);
});

test('readSpill stops at the first line that is damaged or out of order, and wants a header', () => {
  const file = join(dir, 'damaged.outbox.ndjson');
  const box = new Outbox();
  for (const s of ['a', 'b', 'c', 'd']) box.push(text(s));
  box.spill(file, head);
  const lines = readFileSync(file, 'utf8').split('\n');

  writeFileSync(file, [lines[0], lines[1], '{"t":"ev","seq":2,"ev":{"t":"nonsense"}}', lines[3]].join('\n'));
  assert.deepEqual(
    readSpill(file)?.events.map((e) => e.seq),
    [1],
  );
  // a gap: what comes after it must not be applied
  writeFileSync(file, [lines[0], lines[1], lines[3], lines[4]].join('\n'));
  assert.deepEqual(
    readSpill(file)?.events.map((e) => e.seq),
    [1],
  );
  writeFileSync(file, [lines[1], lines[2]].join('\n'));
  assert.equal(readSpill(file), null);
  writeFileSync(file, 'not json\n');
  assert.equal(readSpill(file), null);
});
