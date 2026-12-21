// Computer use: the switches, the platform, the approvals and what reaches the driver, all on a fake screen, mouse and keyboard.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import type { PermissionMode, SessionMessage } from '../../protocol/index.ts';
import { shotSize, toImage, toScreen } from '../src/lib/computer/geometry.ts';
import { computerVerdict } from '../src/modules/sessions/approvals.ts';
import { type FakeComputer, fakeComputer } from './fakes/fake-computer.ts';
import { connect, partText, startTestDaemon, type TestClient, type TestDaemon, useFakeEngines, within } from './helpers.ts';

useFakeEngines();

const NAME = 'ezai-mac.tail1234.ts.net';
let td: TestDaemon;
let c: TestClient;
let mac: FakeComputer;
before(async () => {
  mac = fakeComputer();
  td = await startTestDaemon(
    (cfg) => {
      cfg.profiles.push({ id: 'a', label: 'Work', type: 'claude', color: 1, secretRef: 'keychain:ezai/cu1' });
      cfg.allowedOrigins = [`https://${NAME}`];
    },
    { engines: { computer: mac } },
  );
  await td.app.secrets.set('keychain:ezai/cu1', 'dummy');
  c = await connect(td);
});
after(async () => {
  c.close();
  await td.stop();
});

const idle = async (sid: string) => {
  await within(td.app.service('sessions').wait(sid), 20_000, `turn of ${sid}`);
};
const lastText = async (sid: string) =>
  partText(
    ((await c.request('sessions.get', { id: sid })).messages as SessionMessage[])
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => m.parts)
      .filter((p) => p.type === 'text')
      .at(-1),
  );
const setGlobal = (enabled: boolean) => c.request('computer.set', { enabled });

/** A code session with computer use on, idle after its first turn. */
async function session(permissionMode: PermissionMode = 'ask') {
  await setGlobal(true);
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', prompt: 'hi', permissionMode });
  await idle(s.id);
  await c.request('sessions.update', { id: s.id, computer: true });
  return s.id;
}
/** Sends a computer tool call; answers the approval it asks with `answer`, or none when it asks none. */
async function call(sid: string, tool: string, args: object, answer?: { allow: boolean; remember?: 'session' }) {
  await c.request('sessions.send', { id: sid, prompt: `[computer ${tool} ${JSON.stringify(args)}]` });
  if (answer) {
    const ap = await c.waitEvent('session.approval', (e) => e.sid === sid && e.tool === `mcp__computer__${tool}`);
    await c.request('sessions.approve', { id: sid, aid: ap.aid, ...answer });
  }
  await idle(sid);
  return lastText(sid);
}
const asked = (sid: string) => c.eventsOf('session.approval', (e) => e.sid === sid).length;

test('a screenshot is the size of the display in points, within the long edge and pixel limits, never larger', () => {
  const mbp = { x: 0, y: 0, width: 1512, height: 982, scale: 2 };
  const s = shotSize(mbp);
  assert.ok(s.width <= 1568 && s.width * s.height <= 1_150_000, JSON.stringify(s));
  assert.ok(Math.abs(s.width / s.height - 1512 / 982) < 0.01, 'keeps the aspect');
  assert.deepEqual(shotSize({ x: 0, y: 0, width: 1024, height: 768, scale: 1 }), { width: 1024, height: 768 });
  assert.deepEqual(shotSize({ x: 0, y: 0, width: 3008, height: 1692, scale: 1 }), { width: 1429, height: 804 });
});

test('screenshot pixels map to screen points and back, on a display that does not start at the origin', () => {
  const d = { x: -1920, y: 100, width: 1920, height: 1080, scale: 1 };
  const size = shotSize(d);
  assert.deepEqual(size, { width: 1429, height: 804 });
  const p = toScreen({ x: 1429 / 2, y: 402 }, d, size);
  assert.deepEqual(p, { x: -960, y: 640 });
  assert.deepEqual(toScreen({ x: 0, y: 0 }, d, size), { x: -1920, y: 100 });
  assert.deepEqual(toImage({ x: -1920 + 1920 / 1429, y: 100 + 1080 / 804 }, d, size), { x: 1, y: 1 });
});

test('the mode decides before anyone is asked: looking runs in every mode, acting asks, plan refuses, bypass runs', () => {
  for (const mode of ['ask', 'accept-edits', 'plan', 'bypass'] as const) {
    assert.equal(computerVerdict(mode, 'mcp__computer__screenshot'), true, mode);
    assert.equal(computerVerdict(mode, 'mcp__computer__cursor_position'), true, mode);
  }
  for (const t of ['click', 'double_click', 'right_click', 'move', 'drag', 'type', 'key', 'scroll']) {
    const tool = `mcp__computer__${t}`;
    assert.equal(computerVerdict('ask', tool), null, t);
    assert.equal(computerVerdict('accept-edits', tool), null, t);
    assert.equal(computerVerdict('plan', tool), false, t);
    assert.equal(computerVerdict('bypass', tool), true, t);
  }
  assert.equal(computerVerdict('ask', 'mcp__browser__click'), null, 'not a computer tool');
});

test('off by default: the status says so, a session cannot switch it on, and its engine gets no tools', async () => {
  assert.deepEqual(await c.request('computer.status', {}), {
    supported: true,
    enabled: false,
    permissions: null,
  });
  const s = await c.request('sessions.create', { kind: 'code', profileId: 'a', prompt: 'hi' });
  await idle(s.id);
  const r = await c.raw('sessions.update', { id: s.id, computer: true });
  assert.equal(r.error?.code, 'forbidden');
  assert.match(await call(s.id, 'screenshot', {}), /^Computer: none$/);
  assert.equal(mac.calls.length, 0);
});

test('the settings switch is stored in the config and told to every client; a chat cannot have it', async () => {
  const st = await setGlobal(true);
  assert.equal(st.enabled, true);
  const saved = JSON.parse(readFileSync(join(td.home, 'config.json'), 'utf8'));
  assert.equal(saved.computerUse, true);
  await c.waitEvent('computer.updated', (e) => e.enabled === true);
  const chat = await c.request('sessions.create', { kind: 'chat', profileId: 'a', prompt: 'hi' });
  await idle(chat.id);
  assert.equal((await c.raw('sessions.update', { id: chat.id, computer: true })).error?.code, 'bad_request');
  await setGlobal(false);
  await c.waitEvent('computer.updated', (e) => e.enabled === false);
});

test('a screenshot runs unasked and comes back as an image with its size; a click asks, and lands on the mapped point', async () => {
  const sid = await session();
  mac.calls.length = 0;
  const before = asked(sid);
  assert.equal(await call(sid, 'screenshot', {}), 'Computer: 1330x864');
  assert.equal(asked(sid), before, 'nothing was asked');
  const msgs = (await c.request('sessions.get', { id: sid })).messages as SessionMessage[];
  const result = msgs.flatMap((m) => m.parts).findLast((p) => p.type === 'tool_result');
  assert.equal(result?.type === 'tool_result' && result.images?.[0]?.mediaType, 'image/png');
  assert.deepEqual(mac.calls[0], { op: 'screenshot', size: { width: 1330, height: 864 } });

  assert.equal(await call(sid, 'click', { x: 1000, y: 500 }, { allow: true }), 'Computer: clicked at 1000,500');
  const click = mac.calls.at(-1);
  assert.equal(click?.op, 'click');
  if (click?.op !== 'click') return;
  assert.ok(Math.abs(click.p.x - (1000 * 1512) / 1330) < 1e-9 && Math.abs(click.p.y - (500 * 982) / 864) < 1e-9);
  assert.deepEqual([click.button, click.count, click.modifiers], ['left', 1, []]);
});

test('a refused click never reaches the mouse; "allow for this session" holds for the next one', async () => {
  const sid = await session();
  mac.calls.length = 0;
  assert.match(await call(sid, 'click', { x: 10, y: 10 }, { allow: false }), /^Computer error: denied/);
  assert.equal(mac.calls.length, 0);
  await call(sid, 'click', { x: 10, y: 10 }, { allow: true, remember: 'session' });
  const n = asked(sid);
  assert.equal(await call(sid, 'click', { x: 20, y: 20 }), 'Computer: clicked at 20,20');
  assert.equal(asked(sid), n, 'not asked again');
  assert.equal(mac.calls.filter((x) => x.op === 'click').length, 2);
});

test('plan mode refuses acting and bypass asks nothing', async () => {
  const plan = await session('plan');
  mac.calls.length = 0;
  assert.match(await call(plan, 'type', { text: 'rm -rf' }), /^Computer error: denied/);
  assert.equal(mac.calls.length, 0);
  const free = await session('bypass');
  assert.equal(await call(free, 'key', { keys: 'cmd+space' }), 'Computer: pressed cmd+space');
  assert.deepEqual(mac.calls.at(-1), { op: 'key', strokes: [{ code: 49, modifiers: ['cmd'] }] });
  assert.equal(asked(free), 0);
});

test('every tool maps its arguments onto the driver', async () => {
  const sid = await session('bypass');
  mac.calls.length = 0;
  await call(sid, 'double_click', { x: 0, y: 0, modifiers: 'shift' });
  await call(sid, 'right_click', { x: 0, y: 0 });
  await call(sid, 'move', { x: 0, y: 0 });
  await call(sid, 'drag', { from_x: 0, from_y: 0, to_x: 1329, to_y: 863 });
  await call(sid, 'scroll', { x: 0, y: 0, direction: 'up', amount: 5 });
  await call(sid, 'type', { text: 'héllo' });
  const origin = { x: 0, y: 0 };
  assert.deepEqual(mac.calls, [
    { op: 'click', p: origin, button: 'left', count: 2, modifiers: ['shift'] },
    { op: 'click', p: origin, button: 'right', count: 1, modifiers: [] },
    { op: 'move', p: origin },
    { op: 'drag', from: origin, to: toScreen({ x: 1329, y: 863 }, mac.screen) },
    { op: 'scroll', p: origin, dx: 0, dy: -5 },
    { op: 'type', text: 'héllo' },
  ]);
  mac.pointer = toScreen({ x: 100, y: 200 }, mac.screen);
  assert.equal(await call(sid, 'cursor_position', {}), 'Computer: 100,200');
  assert.match(await call(sid, 'click', { x: 1330, y: 0 }), /^Computer error: 1330,0 is outside the screenshot \(1330x864\)$/);
  assert.match(await call(sid, 'key', { keys: 'cmd+nosuchkey' }), /^Computer error: .*nosuchkey/);
});

test('a missing permission is a clear tool error, and the status shows which one', async () => {
  const sid = await session('bypass');
  mac.perms = { screen: false, accessibility: false };
  try {
    mac.calls.length = 0;
    assert.match(await call(sid, 'screenshot', {}), /^Computer error: Screen Recording/);
    assert.match(await call(sid, 'click', { x: 1, y: 1 }), /^Computer error: Accessibility/);
    assert.equal(mac.calls.length, 0);
    assert.deepEqual((await c.request('computer.status', {})).permissions, { screen: false, accessibility: false });
  } finally {
    mac.perms = { screen: true, accessibility: true };
  }
});

test('switching it off in Settings or in the session stops the next call, also in the middle of a turn', async () => {
  const sid = await session('bypass');
  const svc = td.app.service('computer');
  await c.request('sessions.update', { id: sid, computer: false });
  assert.deepEqual(await svc.callTool(sid, 'click', { x: 1, y: 1 }), {
    content: [{ type: 'text', text: 'Computer use is off for this session.' }],
    isError: true,
  });
  await c.request('sessions.update', { id: sid, computer: true });
  await setGlobal(false);
  const r = await svc.callTool(sid, 'screenshot', {});
  assert.deepEqual(r, { content: [{ type: 'text', text: 'Computer use is off in ezAI Settings.' }], isError: true });
  assert.match(await call(sid, 'screenshot', {}), /^Computer: none$/, 'the next turn has no tools');
});

test('only a client on this computer can switch it on or open System Settings; a remote one may switch it off', async () => {
  await setGlobal(true);
  const ask = (op: string, params: object) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const ws = new WebSocket(td.wsUrl, { headers: { host: NAME, origin: `https://${NAME}`, 'x-forwarded-for': '100.64.0.9' } });
      ws.on('open', () => ws.send(JSON.stringify({ op: 'auth', token: td.token })));
      ws.on('message', (data) => {
        const f = JSON.parse(String(data));
        if (f.ev === 'auth.ok') ws.send(JSON.stringify({ id: 1, op, params }));
        else if (f.id === 1) {
          resolve(f);
          ws.close();
        }
      });
    });
  assert.equal((await ask('computer.openSettings', { pane: 'screen' })).ok, false);
  assert.equal((await ask('computer.set', { enabled: false })).ok, true);
  const on = await ask('computer.set', { enabled: true });
  assert.deepEqual(on.error, { code: 'forbidden', message: 'computer use can only be switched on at this computer' });
  assert.equal((await c.request('computer.status', {})).enabled, false);
  mac.calls.length = 0;
  await c.request('computer.openSettings', { pane: 'accessibility' });
  assert.deepEqual(mac.calls, [{ op: 'openSettings', pane: 'accessibility' }]);
});

test('without a driver (not macOS) computer use is unsupported and cannot be switched on', async () => {
  const t = await startTestDaemon(undefined, { engines: { computer: null } });
  const cc = await connect(t);
  try {
    assert.deepEqual(await cc.request('computer.status', {}), { supported: false, enabled: false, permissions: null });
    assert.equal((await cc.raw('computer.set', { enabled: true })).error?.code, 'unavailable');
    assert.equal((await cc.raw('computer.openSettings', { pane: 'screen' })).error?.code, 'unavailable');
  } finally {
    cc.close();
    await t.stop();
  }
});

test('a session host sends its computer tool calls to the daemon, which drives the screen', async () => {
  const pc = fakeComputer();
  const t = await startTestDaemon(
    (cfg) => {
      cfg.profiles.push({ id: 'h', label: 'H', type: 'claude', color: 1, secretRef: 'keychain:ezai/cu-h' });
      cfg.computerUse = true;
    },
    { sessionHosts: true, engines: { computer: pc } },
  );
  await t.app.secrets.set('keychain:ezai/cu-h', 'dummy');
  const cc = await connect(t);
  try {
    const s = await cc.request('sessions.create', { kind: 'code', profileId: 'h', prompt: 'hi', permissionMode: 'bypass' });
    await within(t.app.service('sessions').wait(s.id), 20_000, 'first turn');
    await cc.request('sessions.update', { id: s.id, computer: true });
    await cc.request('sessions.send', { id: s.id, prompt: '[computer screenshot {}]' });
    await within(t.app.service('sessions').wait(s.id), 20_000, 'screenshot turn');
    const msgs = (await cc.request('sessions.get', { id: s.id })).messages as SessionMessage[];
    assert.equal(partText(msgs.at(-1)?.parts.findLast((p) => p.type === 'text')), 'Computer: 1330x864');
    assert.equal(pc.calls[0]?.op, 'screenshot');
  } finally {
    cc.close();
    await t.stop();
  }
});
