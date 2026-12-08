import { expect, test } from '@playwright/test';
import { daemonRequest, login } from './helpers.ts';

/** The e2e daemon is shared: no skill may outlive this file's tests. */
async function clear() {
  const { skills } = (await daemonRequest('skills.list')) as { skills: { id: string }[] };
  for (const s of skills) await daemonRequest('skills.delete', { id: s.id });
}

test.beforeEach(async ({ page }) => {
  await clear();
  await login(page);
});
test.afterEach(clear);

test('browse: search skills.sh, preview the files and SKILL.md, install; the row appears switched off', async ({ page }) => {
  await page.goto('/#/skills');
  await page.locator('[data-part="skills-hub"]').click();
  await page.locator('[data-part="skill-hub-input"]').fill('release');
  await page.locator('[data-part="skill-hub-search"]').click();
  const result = page.locator('[data-part="skill-hub-item"][data-skill-id="release-notes"]');
  await expect(result.locator('[data-part="skill-hub-name"]')).toHaveText('release-notes');
  await expect(result.locator('[data-part="skill-hub-source"]')).toHaveText('acme/tools');
  await expect(result.locator('[data-part="skill-hub-installs"]')).toHaveText('4,321 installs');

  await result.locator('[data-part="skill-hub-look"]').click();
  await expect(result.locator('[data-part="skill-hub-file"]')).toHaveCount(2);
  await expect(result.locator('[data-part="skill-hub-files"]')).toContainText('scripts/changes.sh');
  await expect(result.locator('[data-part="skill-hub-text"]')).toContainText('Group the changes by area.');

  await result.locator('[data-part="skill-hub-install"]').click();
  await expect(result.locator('[data-part="skill-hub-install"]')).toHaveText('Installed');
  await expect(result.locator('[data-part="skill-hub-install"]')).toBeDisabled();
  await page.locator('[data-part="skill-hub-cancel"]').click();

  const item = page.locator('[data-part="skill-item"][data-skill="release-notes"]');
  await expect(item).toHaveAttribute('data-enabled', 'false');
  await expect(item.locator('[data-part="skill-toggle"]')).not.toBeChecked();
  await expect(item.locator('[data-part="skill-description"]')).toHaveText('Write release notes');
});

test('browse: a pasted GitHub URL lists the skills of that repository', async ({ page }) => {
  await page.goto('/#/skills');
  await page.locator('[data-part="skills-hub"]').click();
  await page.locator('[data-part="skill-hub-input"]').fill('https://github.com/acme/tools');
  await page.locator('[data-part="skill-hub-input"]').press('Enter');
  const result = page.locator('[data-part="skill-hub-item"][data-skill-id="release-notes"]');
  await expect(result.locator('[data-part="skill-hub-source"]')).toHaveText('acme/tools/skills/release-notes');
  await expect(result.locator('[data-part="skill-hub-installs"]')).toHaveCount(0);
  await result.locator('[data-part="skill-hub-install"]').click();
  await expect(result.locator('[data-part="skill-hub-install"]')).toHaveText('Installed');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-part="skill-item"][data-skill="release-notes"]')).toHaveAttribute('data-enabled', 'false');
});
