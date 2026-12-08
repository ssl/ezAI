// Fails when an op or an event of the protocol is used by no test, so a new one cannot land without one.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const protocol = join(here, '../../protocol');

/** The keys of the one interface a protocol file declares. */
function names(file: string, declaration: string): string[] {
  const source = readFileSync(join(protocol, file), 'utf8');
  const body = source.slice(source.indexOf(`export interface ${declaration} {`)).split('\n}\n')[0] ?? '';
  return [...body.matchAll(/^ {2}'?([A-Za-z][\w.]*)'?: /gm)].flatMap((m) => m[1] ?? []);
}

const tests = readdirSync(here)
  .filter((name) => name.endsWith('.test.ts') && name !== basename(import.meta.filename))
  .map((name) => readFileSync(join(here, name), 'utf8'))
  .join('\n');

const used = (pattern: RegExp): Set<string> => new Set([...tests.matchAll(pattern)].flatMap((m) => m[1] ?? []));

test('every op of the protocol is requested by a test', () => {
  const ops = names('ops.ts', 'OpResults');
  assert.ok(ops.length > 80, `only ${ops.length} ops found in protocol/ops.ts`);
  const requested = used(/\b(?:request|raw)\(\s*'([\w.]+)'/g);
  assert.deepEqual(
    ops.filter((op) => !requested.has(op)),
    [],
  );
});

test('every event of the protocol is waited for or read by a test', () => {
  const events = names('events.ts', 'EventPayloads');
  assert.ok(events.length > 30, `only ${events.length} events found in protocol/events.ts`);
  const read = used(/(?:\b(?:waitEvent|eventsOf)\(\s*|\bev(?:: | === ))'([\w.]+)'/g);
  assert.deepEqual(
    events.filter((ev) => !read.has(ev)),
    [],
  );
});
