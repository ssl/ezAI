import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { contextOf, sdkExtras } from '../src/sessions/claude-sdk-mapping.ts';
import { connect, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines } from './helpers.ts';

useFakeEngines();

let td: TestDaemon;
let c: TestClient;
let cwd: string;
before(async () => {
  td = await startTestDaemon((cfg) => {
    cfg.profiles.push({ id: 'a', label: 'A', type: 'claude', color: 1, secretRef: 'keychain:ezai/session-settings-a' });
  });
  await td.app.secrets.set('keychain:ezai/session-settings-a', 'dummy');
  cwd = join(td.home, 'proj');
  mkdirSync(cwd);
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});
const idle = (sid: string) => c.waitEvent('session.updated', (e) => e.session.id === sid && e.session.status === 'idle');

test('the context size after a turn is on SessionInfo and in session.usage', async () => {
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'ctx' });
  await idle(s.id);
  const u = c.eventsOf('session.usage', (e) => e.sid === s.id)[0];
  assert.deepEqual(u?.context, { used: 1000, window: 200000 });
  assert.deepEqual((await c.request('sessions.get', { id: s.id })).session.context, { used: 1000, window: 200000 });
});

test('contextOf takes the window of the main model, falls back to the largest and sums input and cache tokens', () => {
  const mu = { 'claude-sonnet-5-5': { contextWindow: 200000 }, 'claude-haiku-5-5': { contextWindow: 1000000 } };
  const u = { input_tokens: 10, cache_read_input_tokens: 200, cache_creation_input_tokens: 30, output_tokens: 999 };
  assert.deepEqual(contextOf(u, mu, 'claude-sonnet-5-5').context, { used: 240, window: 200000 });
  assert.deepEqual(contextOf(u, mu, 'other').context, { used: 240, window: 1000000 });
  assert.deepEqual(contextOf(u, {}, null), {});
});

test('effort and browser can be set on create and update and have defaults', async () => {
  const d = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'x' });
  assert.equal(d.effort, 'default');
  assert.equal(d.browser, true); // the browser is always there for code sessions
  await idle(d.id);
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'x', effort: 'high' });
  assert.equal(s.effort, 'high');
  assert.equal(s.browser, true);
  await idle(s.id);
  const u = await c.request('sessions.update', { id: s.id, effort: 'max', browser: false });
  assert.equal(u.effort, 'max');
  assert.equal(u.browser, false);
  assert.equal((await c.raw('sessions.update', { id: s.id, effort: 'bogus' })).error?.code, 'bad_request');
  assert.equal((await c.request('sessions.get', { id: s.id })).session.effort, 'max');
});

test('effort and additional directories reach the SDK options', async () => {
  assert.deepEqual(sdkExtras({ effort: 'default', additionalDirectories: [] }), {});
  assert.deepEqual(sdkExtras({ effort: 'xhigh', additionalDirectories: ['/x'] }), {
    effort: 'xhigh',
    additionalDirectories: ['/x'],
  });
});
