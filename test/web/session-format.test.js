// Texts of the session screen that follow the language of the page.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadTranslations } from './helpers.js';

const { elapsed } = await import('../../web/core/format.js');
const { mcpStatusText } = await import('../../web/components/session/util.js');
const { usageText } = await import('../../web/components/session/header.js');

test('elapsed time and MCP states in Dutch; a state without a translation shows as sent', async () => {
  await loadTranslations('nl');
  assert.equal(elapsed(5), '5 s');
  assert.equal(elapsed(65), '1 min 5 s');
  assert.equal(mcpStatusText('needs-auth'), 'aanmelden nodig');
  assert.equal(mcpStatusText('connected'), 'verbonden');
  assert.equal(mcpStatusText('rebooting'), 'rebooting');
});

test('elapsed time in English, and the cost in the format of the page language', async () => {
  await loadTranslations('en');
  assert.equal(elapsed(5), '5s');
  assert.equal(elapsed(125), '2m 5s');
  assert.equal(usageText({ in: 1200, out: 300, cost: 0.0123 }), '1,200 in, 300 out · $0.012');
  await loadTranslations('nl');
  assert.match(usageText({ in: 1200, out: 300, cost: 1.5 }), /1\.200 .* 300 .* US\$\s?1,50$/);
});
