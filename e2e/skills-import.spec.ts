import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { daemonRequest, e2eInfo, login } from './helpers.ts';

const source = () => join(e2eInfo().work, 'skill-to-import');
const md = '---\nname: imported-notes\ndescription: Notes from a folder\n---\nKeep them short.\n';

/** The e2e daemon is shared: no skill or folder may outlive this file's tests. */
async function clear() {
  const { skills } = (await daemonRequest('skills.list')) as { skills: { id: string }[] };
  for (const s of skills) await daemonRequest('skills.delete', { id: s.id });
  rmSync(source(), { recursive: true, force: true });
}

test.beforeEach(async ({ page }) => {
  await clear();
  mkdirSync(source(), { recursive: true });
  await login(page);
});
test.afterEach(clear);

test('import: a folder with a SKILL.md becomes a skill; the source folder stays as it was', async ({ page }) => {
  writeFileSync(join(source(), 'SKILL.md'), md);
  await page.goto('/#/skills');
  await page.locator('[data-part="skills-import"]').click();
  await page.locator('[data-part="skill-path-input"]').fill(source());
  await page.locator('[data-part="skill-save"]').click();
  await expect(page.locator('[data-part="skill-import-form"]')).toHaveCount(0);
  const item = page.locator('[data-part="skill-item"][data-skill="imported-notes"]');
  await expect(item.locator('[data-part="skill-description"]')).toHaveText('Notes from a folder');
  await expect(item.locator('[data-part="skill-folder"]')).toHaveAttribute('title', /\/skills\/imported-notes$/);
  await expect(item).toHaveAttribute('data-enabled', 'true');
  expect(readFileSync(join(source(), 'SKILL.md'), 'utf8')).toBe(md);
});

test('import: a folder without a SKILL.md is refused in the sheet, and no skill is made', async ({ page }) => {
  await page.goto('/#/skills');
  await page.locator('[data-part="skills-import"]').click();
  await page.locator('[data-part="skill-path-input"]').fill(source());
  await page.locator('[data-part="skill-save"]').click();
  await expect(page.locator('[data-part="skill-import-form"] [data-part="sheet-msg"]')).toContainText('SKILL.md');
  await expect(page.locator('[data-part="skill-import-form"]')).toBeVisible();
  expect(((await daemonRequest('skills.list')) as { skills: unknown[] }).skills).toEqual([]);
});
