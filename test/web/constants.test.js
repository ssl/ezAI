import assert from 'node:assert/strict';
import test from 'node:test';
import { PERMISSION_MODES, EFFORTS as PROTOCOL_EFFORTS } from '../../protocol/index.ts';
import { AGENT_MODES, EFFORTS, MODES, ROUTINE_MODES } from '../../web/core/constants.js';

test('the web app offers exactly the modes and efforts the protocol knows', () => {
  assert.deepEqual(MODES, [...PERMISSION_MODES]);
  assert.deepEqual(EFFORTS, [...PROTOCOL_EFFORTS]);
});

test('the form orders are the same modes, only arranged differently', () => {
  for (const list of [ROUTINE_MODES, AGENT_MODES]) assert.deepEqual([...list].sort(), [...PERMISSION_MODES].sort());
  assert.equal(ROUTINE_MODES[0], 'plan');
  assert.equal(AGENT_MODES[0], 'accept-edits');
});
