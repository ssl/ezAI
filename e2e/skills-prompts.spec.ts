import { expect, type Page, test } from '@playwright/test';
import { choose, daemonRequest, holdRequests, hookSockets, login, releaseRequests, startSession } from './helpers.ts';

/** The e2e daemon is shared: no skill or prompt may outlive this file's tests. */
async function clear() {
  const { skills } = (await daemonRequest('skills.list')) as { skills: { id: string }[] };
  for (const s of skills) await daemonRequest('skills.delete', { id: s.id });
  const prompts = (await daemonRequest('prompts.list')) as { id: string }[];
  for (const p of prompts) await daemonRequest('prompts.delete', { id: p.id });
}

test.beforeEach(async ({ page }) => {
  await clear();
  await login(page);
});
test.afterEach(clear);

const suggestion = (page: Page, name: string) =>
  page.locator('[data-part="suggest-item"]', { has: page.locator('[data-part="suggest-name"]', { hasText: new RegExp(`^/${name}$`) }) });

test('skills: create one from the empty page, a Claude session lists it under /; switched off it is gone', async ({ page }) => {
  await page.goto('/#/skills');
  await expect(page.locator('[data-part="page-empty"][data-empty="skills"]')).toBeVisible();
  await expect(page.locator('[data-part="page-head"] h1')).toHaveText('Skills');
  // the head holds the page's action; the empty state does not repeat it
  await expect(page.locator('[data-part="page-empty"][data-empty="skills"] button')).toHaveCount(0);
  await page.locator('[data-part="skills-new"]').click();
  await page.locator('[data-part="skill-name-input"]').fill('release-notes');
  await page.locator('[data-part="skill-description-input"]').fill('Use when asked for release notes');
  await page.locator('[data-part="skill-instructions-input"]').fill('Group the changes by area.');
  await expect(page.locator('[data-part="skill-scope-all"]')).toBeChecked();
  await page.locator('[data-part="skill-save"]').click();
  const item = page.locator('[data-part="skill-item"][data-skill="release-notes"]');
  await expect(item.locator('[data-part="skill-description"]')).toHaveText('Use when asked for release notes');
  await expect(item.locator('[data-part="skill-folder"]')).toContainText('release-notes');
  await expect(item.locator('[data-part="skill-folder"]')).toHaveAttribute('title', /\/skills\/release-notes$/);
  await expect(item.locator('[data-part="skill-scope"]')).toHaveAttribute('data-scope', 'all');

  // the sheet edits SKILL.md itself
  await item.locator('[data-part="skill-edit"]').click();
  const text = page.locator('[data-part="skill-text-input"]');
  await expect(text).toHaveValue(
    /^---\nname: release-notes\ndescription: Use when asked for release notes\n---\n\nGroup the changes by area\.\n$/,
  );
  await text.fill('---\nname: release-notes\ndescription: Notes for a release\n---\nGroup them.\n');
  await page.locator('[data-part="skill-save"]').click();
  await expect(item.locator('[data-part="skill-description"]')).toHaveText('Notes for a release');

  await startSession(page, 'hello');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: hello');
  const ta = page.locator('[data-part="composer-input"]');
  await ta.fill('/rel');
  await expect(suggestion(page, 'release-notes')).toContainText('Notes for a release');
  await ta.fill('');
  const session = page.url();

  await page.goto('/#/skills');
  await item.locator('[data-part="skill-toggle"]').click();
  await expect(item).toHaveAttribute('data-enabled', 'false');
  await page.goto(session);
  await page.locator('[data-part="composer-input"]').fill('/re');
  await expect(suggestion(page, 'rename')).toBeVisible();
  await expect(suggestion(page, 'release-notes')).toHaveCount(0);
});

test('prompts: create one, call it with /name and arguments in a chat; the echo shows the text it became', async ({ page }) => {
  await page.goto('/#/prompts');
  await expect(page.locator('[data-part="page-empty"][data-empty="prompts"]')).toBeVisible();
  await page.locator('[data-part="prompts-new"]').click();
  await page.locator('[data-part="prompt-name-input"]').fill('review');
  await page.locator('[data-part="prompt-description-input"]').fill('Review a file');
  await page.locator('[data-part="prompt-text-input"]').fill('Please review $ARGUMENTS carefully.');
  await page.locator('[data-part="prompt-save"]').click();
  const item = page.locator('[data-part="prompt-item"]', { hasText: '/review' });
  await expect(item.locator('[data-part="prompt-description"]')).toHaveText('Review a file');

  // a chat on the API account: the prompt is offered at New and expanded before it is sent
  await page.goto('/#/new');
  await choose(page, 'ns-profile', 'router');
  await page.locator('[data-part="ns-kind-option"][data-kind="chat"]').click();
  await page.locator('[data-part="ns-model"]').click();
  await page.locator('[data-part="model-row"][data-model="stub/coder"]').click();
  const ns = page.locator('[data-part="ns-prompt"]');
  await ns.fill('/rev');
  await expect(suggestion(page, 'review').locator('[data-part="suggest-prompt"]')).toHaveText('Prompt');
  await ns.press('Tab');
  await expect(ns).toHaveValue('/review ');
  await ns.pressSequentially('app.js');
  await page.locator('[data-part="ns-submit"]').click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: Please review app.js carefully.');

  // and in the composer of the session
  const ta = page.locator('[data-part="composer-input"]');
  await ta.fill('/review notes.md');
  await page.keyboard.press('Escape');
  await ta.press('Enter');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: Please review notes.md carefully.');
  await expect(page.locator('[data-part="message-user"]').last()).toContainText('Please review notes.md carefully.');
});

test('prompts: one scoped to another account is not offered, and goes out as typed', async ({ page }) => {
  await daemonRequest('prompts.create', { name: 'worky', text: 'Only for work.', scope: ['work'] });
  await startSession(page, '/worky');
  await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: /worky');
  await page.locator('[data-part="composer-input"]').fill('/');
  await expect(suggestion(page, 'rename')).toBeVisible();
  await expect(suggestion(page, 'worky')).toHaveCount(0);
});

test('skills: an editor opened while a flip of the switch is on its way starts from the flip, and saving keeps it', async ({ page }) => {
  await daemonRequest('skills.create', { name: 'flip-skill', description: 'Use when flipping', enabled: false, scope: 'all' });
  await hookSockets(page);
  await page.goto('/#/skills');
  const item = page.locator('[data-part="skill-item"]', { hasText: 'flip-skill' });
  await expect(item).toHaveAttribute('data-enabled', 'false');
  await holdRequests(page, '"skills.update"');
  await item.locator('[data-part="skill-toggle"]').click();
  await item.locator('[data-part="skill-edit"]').click();
  await expect(page.locator('[data-part="skill-enabled-input"]')).toBeChecked();
  await holdRequests(page, '');
  await releaseRequests(page);
  await page.locator('[data-part="skill-save"]').click();
  await expect(item).toHaveAttribute('data-enabled', 'true');
  const { skills } = (await daemonRequest('skills.list')) as { skills: { name: string; enabled: boolean }[] };
  expect(skills.find((s) => s.name === 'flip-skill')?.enabled).toBe(true);
});
