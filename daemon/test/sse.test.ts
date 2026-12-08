import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type SseEvent, sse } from '../src/lib/sse.ts';

/** A response whose body arrives in exactly these pieces; `cancelled` turns true when the reader gives up early. */
function chunked(pieces: Array<string | Uint8Array>): { res: Response; state: { cancelled: boolean } } {
  const state = { cancelled: false };
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(ctl) {
      const p = pieces[i++];
      if (p === undefined) ctl.close();
      else ctl.enqueue(typeof p === 'string' ? enc.encode(p) : p);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { res: new Response(body), state };
}

async function all(pieces: Array<string | Uint8Array>): Promise<SseEvent[]> {
  const out: SseEvent[] = [];
  for await (const e of sse(chunked(pieces).res)) out.push(e);
  return out;
}

test('events with names, multi-line data, comments and CRLF', async () => {
  assert.deepEqual(
    await all([': keep-alive\r\n', 'event: ping\r\ndata: {}\r\n\r\n', 'data: one\ndata: two\n\n', 'data:no-space\r\rdata: [DONE]\n\n']),
    [{ event: 'ping', data: '{}' }, { data: 'one\ntwo' }, { data: 'no-space' }, { data: '[DONE]' }],
  );
});

test('a line split across chunks, a CRLF split in two, and a UTF-8 character split mid-sequence', async () => {
  const euro = new TextEncoder().encode('data: €uro\n\n');
  assert.deepEqual(await all(['eve', 'nt: delta\nda', 'ta: hel', 'lo\r', '\ndata: again\r\n\r\n', euro.slice(0, 7), euro.slice(7)]), [
    { event: 'delta', data: 'hello\nagain' },
    { data: '€uro' },
  ]);
});

test('an event without its closing blank line still arrives at the end of the stream', async () => {
  assert.deepEqual(await all(['data: last']), [{ data: 'last' }]);
});

test('stopping early cancels the body', async () => {
  const { res, state } = chunked(['data: 1\n\n', 'data: 2\n\n', 'data: 3\n\n']);
  for await (const e of sse(res)) {
    assert.equal(e.data, '1');
    break;
  }
  assert.equal(state.cancelled, true);
});
