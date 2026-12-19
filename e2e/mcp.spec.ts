import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { daemonRequest, holdRequests, hookSockets, login, releaseRequests, startSession } from './helpers.ts';

const FAKE_MCP = join(import.meta.dirname, '..', 'daemon', 'test', 'fakes', 'fake-mcp.ts');
const TOKEN = 'e2e-secret-token-4242';
const tokenTool = `token_${createHash('sha256').update(TOKEN).digest('hex').slice(0, 8)}`;

/** The e2e daemon is shared: no server may outlive this file's tests. */
async function clearServers() {
  const servers = (await daemonRequest('mcp.list')) as { id: string }[];
  for (const s of servers) await daemonRequest('mcp.delete', { id: s.id });
}

test.beforeEach(async ({ page }) => {
  await clearServers();
  await login(page);
});
test.afterEach(clearServers);

test('mcp: add a stdio server with a secret, test it, scope it to one account', async ({ page }) => {
  await page.goto('/#/mcp');
  await expect(page.locator('[data-part="page-empty"][data-empty="mcp"]')).toBeVisible();
  // the head holds the page's action; the empty state does not repeat it
  await expect(page.locator('[data-part="page-empty"][data-empty="mcp"] button')).toHaveCount(0);
  await page.locator('[data-part="mcp-new"]').click();
  await page.locator('[data-part="mcp-name-input"]').fill('fake');
  await expect(page.locator('[data-part="mcp-transport-input"]')).toHaveAttribute('data-value', 'stdio');
  await page.locator('[data-part="mcp-command-input"]').fill(process.execPath);
  await page.locator('[data-part="mcp-args-input"]').fill(FAKE_MCP);
  await page.locator('[data-vars="env"] ~ [data-part="mcp-var-add"]').click();
  await page.locator('[data-part="mcp-var-name"]').fill('FAKE_MCP_TOKEN');
  await page.locator('[data-part="mcp-var-value"]').fill(TOKEN);
  await expect(page.locator('[data-part="mcp-scope-all"]')).toBeChecked();
  await page.locator('[data-part="mcp-save"]').click();

  const item = page.locator('[data-part="mcp-item"]', { hasText: 'fake' });
  await expect(item).toBeVisible();
  await expect(item.locator('[data-part="mcp-target"]')).toContainText('fake-mcp.ts');
  await expect(item.locator('[data-part="mcp-secrets"]')).toHaveText('Stored variables: FAKE_MCP_TOKEN');
  await expect(item.locator('[data-part="mcp-scope"]')).toHaveAttribute('data-scope', 'all');

  await item.locator('[data-part="mcp-test-run"]').click();
  const result = item.locator('[data-part="mcp-test"]');
  await expect(result).toHaveAttribute('data-state', 'ok');
  await expect(result).toContainText('2 tools');
  await expect(result.locator('[data-part="mcp-tool"]')).toHaveText([/^echo/, new RegExp(`^${tokenTool}`)]);

  // the value is stored, never shown: the field is empty and says so
  await item.locator('[data-part="mcp-edit"]').click();
  const value = page.locator('[data-part="mcp-var-value"]');
  await expect(value).toHaveValue('');
  await expect(value).toHaveAttribute('data-stored', '');
  await expect(value).toHaveAttribute('placeholder', 'Stored');
  await page.locator('[data-part="mcp-scope-some"]').check();
  await page.locator('[data-part="mcp-account"][data-profile="work"]').check();
  await page.locator('[data-part="mcp-save"]').click();
  await expect(item.locator('[data-part="mcp-scope"]')).toHaveAttribute('data-scope', 'some');
  await expect(item.locator('[data-part="mcp-scope"]')).toContainText('Work');
  expect(await page.content()).not.toContain(TOKEN);

  // an empty stored field kept the value: the test still sees the token
  await item.locator('[data-part="mcp-test-run"]').click();
  await expect(item.locator('[data-part="mcp-tool"]').last()).toContainText(tokenTool);

  await startSession(page, 'which servers [mcp]', 'work');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('MCP: fake(stdio), ezai(stdio)');
  // the other account gets only ezAI's own session tools
  await startSession(page, 'which servers [mcp]', 'personal');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('MCP: ezai(stdio) key');
});

test('an editor opened while a flip of the switch is on its way starts from the flip, and saving keeps it', async ({ page }) => {
  await daemonRequest('mcp.create', { name: 'flip', transport: 'stdio', command: 'echo', args: [], enabled: false, scope: 'all' });
  await hookSockets(page);
  await page.goto('/#/mcp');
  const item = page.locator('[data-part="mcp-item"]', { hasText: 'flip' });
  await expect(item).toHaveAttribute('data-enabled', 'false');
  await holdRequests(page, '"mcp.update"');
  await item.locator('[data-part="mcp-toggle"]').click();
  await item.locator('[data-part="mcp-edit"]').click();
  await expect(page.locator('[data-part="mcp-enabled-input"]')).toBeChecked();
  await holdRequests(page, '');
  await releaseRequests(page);
  await page.locator('[data-part="mcp-save"]').click();
  await expect(item).toHaveAttribute('data-enabled', 'true');
  expect(((await daemonRequest('mcp.list')) as { name: string; enabled: boolean }[]).find((s) => s.name === 'flip')?.enabled).toBe(true);
});
