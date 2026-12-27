// Themes as the browser paints them.
import { expect, test } from '@playwright/test';
import { choose, login, startSession } from './helpers.ts';

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('the light theme: a session reads with enough contrast, from the rail to the composer', async ({ page }) => {
  await page.goto('/#/settings');
  await choose(page, 'settings-theme', 'default-light');
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'light');
  try {
    await startSession(page, 'hello');
    await expect(page.locator('[data-part="message-assistant"]').last()).toContainText('Echo: hello');
    const ratios = await page.evaluate(() => {
      const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('no canvas');
      /** What the browser paints for a CSS colour, as sRGB with alpha. */
      const rgba = (color: string) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        const [r = 0, g = 0, b = 0, a = 0] = ctx.getImageData(0, 0, 1, 1).data;
        return [r, g, b, a / 255];
      };
      const over = (top: number[], under: number[]) =>
        top.slice(0, 3).map((c, i) => c * (top[3] ?? 1) + (under[i] ?? 0) * (1 - (top[3] ?? 1)));
      /** The colour behind an element: its own background over those of its ancestors. */
      const backdrop = (el: Element | null): number[] => {
        if (!el) return [255, 255, 255];
        const own = rgba(getComputedStyle(el).backgroundColor);
        return own[3] === 1 ? own.slice(0, 3) : over(own, backdrop(el.parentElement));
      };
      const lum = (c: number[]) => {
        const [r = 0, g = 0, b = 0] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const parts = ['nav-link', 'message-user', 'message-assistant', 'composer-input', 'mode-pill', 'model-pill', 'session-actions'];
      return parts.map((part) => {
        const el = document.querySelector(`[data-part="${part}"]`);
        if (!el) return { part, ratio: 0 };
        const bg = backdrop(el);
        const [hi, lo] = [lum(over(rgba(getComputedStyle(el).color), bg)), lum(bg)].sort((a, b) => b - a);
        return { part, ratio: Math.round((((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05)) * 10) / 10 };
      });
    });
    for (const { part, ratio } of ratios) expect(ratio, part).toBeGreaterThanOrEqual(4.5);
  } finally {
    await page.goto('/#/settings');
    await choose(page, 'settings-theme', 'default-dark');
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
  }
});

test('a theme with an odd id or a token value that leaves its declaration still only sets the clean tokens', async ({ page }) => {
  const css = await page.evaluate(async () => {
    const { applyTheme } = await import('/core/ui.js' as string);
    applyTheme({
      id: 'x"] {} body { display: none } [y="',
      name: 'Odd',
      mode: 'dark',
      tokens: {
        accent: 'rgb(1, 2, 3)',
        danger: 'red; } body { display: none } :root {',
        warning: 'a<b',
        success: 'a>b',
        bg: 'a;b',
        surface: 'a{b',
        text: 'a}b',
      },
    });
    return {
      rule: document.getElementById('ez-theme-tokens')?.textContent,
      accent: getComputedStyle(document.documentElement).getPropertyValue('--ez-accent').trim(),
      body: getComputedStyle(document.body).display,
    };
  });
  expect(css.rule).toBe(':root[data-theme] {\n  --ez-accent: rgb(1, 2, 3);\n}');
  expect(css.accent).toBe('rgb(1, 2, 3)');
  expect(css.body).not.toBe('none');
});

test('picking a value in a select field tells its listener once, with the field as the target', async ({ page }) => {
  await page.goto('/#/new');
  await page.evaluate(async () => {
    const { selectField } = await import('/core/select.js' as string);
    const seen: { target: boolean; bubbles: boolean }[] = [];
    const field = selectField({
      'data-part': 'probe-select',
      'aria-label': 'Probe',
      options: [
        { value: 'personal', label: 'Personal' },
        { value: 'work', label: 'Work' },
      ],
      value: 'personal',
      onchange: (e: Event) => seen.push({ target: e.target === field, bubbles: e.bubbles }),
    });
    Object.assign(window, { __seen: seen });
    document.querySelector('[data-part="view"]')?.prepend(field);
  });
  await choose(page, 'probe-select', 'work');
  await expect(page.locator('[data-part="probe-select"]')).toHaveAttribute('data-value', 'work');
  expect(await page.evaluate(() => (window as Window & { __seen?: unknown[] }).__seen)).toEqual([{ target: true, bubbles: true }]);
});
