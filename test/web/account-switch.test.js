import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeClient, fakeDom, profile, session } from './helpers.js';

fakeDom();
const { createAccountSwitch } = await import('../../web/components/session/account-switch.js');
const { createSessionData } = await import('../../web/components/session/session-data.js');

test('a handover goes to the new session with its id encoded for the address', async () => {
  const data = createSessionData(() => [profile(), profile({ id: 'work', label: 'Work' })]);
  data.setSession(session());
  /** @type {unknown[]} */
  const failures = [];
  const accounts = createAccountSwitch({
    client: fakeClient({ reply: (op) => (op === 'sessions.handover' ? session({ id: 'a/b?c#d' }) : {}) }),
    id: 's1',
    data,
    append: (node) => node,
    notice: () => {},
    fail: (e) => failures.push(e),
    onTransferred: () => {},
  });
  await accounts.start('handover', 'work');
  assert.deepEqual(failures, []);
  assert.equal(location.hash, '#/s/a%2Fb%3Fc%23d');
});
