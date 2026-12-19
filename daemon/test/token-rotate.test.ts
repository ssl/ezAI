// `ezai token --rotate` replaces the key of the session tools too: old tool tokens stop working, a session's next turn gets a new one.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { rotateMainToken, toolToken, toolTokenKey } from '../src/core/token.ts';
import {
  connect,
  killSessionHosts,
  partText,
  startTestDaemon,
  type TestClient,
  type TestDaemon,
  useFakeEngines,
  within,
} from './helpers.ts';

useFakeEngines({ chat: true });

let td: TestDaemon;
let c: TestClient;
before(async () => {
  // in session hosts, as a turn runs when the daemon has them
  td = await startTestDaemon(
    (cfg) => {
      cfg.profiles.push({ id: 'a', label: 'Work', type: 'claude', color: 1, secretRef: 'keychain:ezai/rot1' });
    },
    { sessionHosts: true },
  );
  await td.app.secrets.set('keychain:ezai/rot1', 'dummy');
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
  killSessionHosts(td.home);
});

const idle = async (sid: string) =>
  assert.equal((await within(td.app.service('sessions').wait(sid), 20_000, `turn of ${sid}`)).status, 'idle');
const last = async (sid: string) =>
  partText(
    (await c.request('sessions.get', { id: sid })).messages
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => m.parts)
      .at(-1),
  );
async function turn(sid: string, prompt: string): Promise<string> {
  await c.request('sessions.send', { id: sid, prompt });
  await idle(sid);
  return last(sid);
}

test('after a rotation the old tool token is refused and its connection closed; the next turn runs the tools with a new one', async () => {
  const cwd = join(td.home, 'proj');
  mkdirSync(cwd);
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', cwd, prompt: 'first', permissionMode: 'bypass' });
  await idle(s.id);
  const keyBefore = await turn(s.id, '[mcp]');
  assert.match(keyBefore, /key: [0-9a-f]{16}$/);
  assert.match(await turn(s.id, '[sessions list_sessions {}]'), /^Tool: .*"first"/);

  const oldToken = toolToken(td.app.toolKey(), s.id);
  const old = await connect(td, { token: oldToken });
  const oldClosed = new Promise<string>((resolve) => old.ws.on('close', (_code, reason) => resolve(String(reason))));
  const keyFile = toolTokenKey();
  process.env.EZAI_HOME = td.home;
  const fresh = rotateMainToken();
  assert.ok(!toolTokenKey().equals(keyFile), 'a new key');
  c.close();
  c = await connect(td, { token: fresh });
  assert.equal(await within(oldClosed, 5000, 'the old tool connection closing'), 'token rotated');
  await assert.rejects(connect(td, { token: oldToken }), 'the old tool token is refused');

  const newToken = toolToken(td.app.toolKey(), s.id);
  assert.notEqual(newToken, oldToken);
  const ok = await connect(td, { token: newToken });
  assert.equal((await ok.request('sessionTools.list')).sessions.length, 1);
  ok.close();

  const keyAfter = await turn(s.id, '[mcp]');
  assert.notEqual(keyAfter, keyBefore, 'the engine starts its MCP servers again, with the new token');
  assert.match(await turn(s.id, '[sessions list_sessions {}]'), /^Tool: .*"first"/);
});
