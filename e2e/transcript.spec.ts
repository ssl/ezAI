// The streaming path of the transcript, run as a module in a real page: markdown needs a real DOM.
import { expect, type Page, test } from '@playwright/test';
import { login } from './helpers.ts';

type Step = ['history' | 'message', string, string] | ['delta', string, string] | ['reset'] | ['settle'];

/** Plays the steps on a fresh transcript and returns, per row, whether it still streams and its text. */
const play = (page: Page, steps: Step[]) =>
  page.evaluate(async (list) => {
    const path = '/components/session/transcript.js';
    const { createTranscript } = await import(path);
    const host = document.createElement('div');
    document.body.append(host);
    const view = createTranscript({
      append: (node: HTMLElement) => {
        host.append(node);
        return node;
      },
      scroll: () => {},
      canRewind: () => false,
      onRewind: () => {},
      onToolInput: () => {},
      onAnswer: async () => {},
    });
    const reply = (id: string, text: string) => ({
      id,
      role: 'assistant',
      parts: [{ type: 'text', text }],
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const frame = () => new Promise((done) => requestAnimationFrame(done));
    for (const [kind, id, text] of list) {
      if (kind === 'history') view.history(reply(id ?? '', text ?? ''));
      else if (kind === 'message') view.message(reply(id ?? '', text ?? ''));
      else if (kind === 'delta') view.delta({ id: 's1', messageId: id, part: 'text', text });
      else if (kind === 'reset') view.reset();
      // long enough for any buffered text to run out
      else for (let i = 0; i < 20; i++) await frame();
    }
    const rows = [...host.children].map((row) => ({
      streaming: !!row.querySelector('[data-streaming="true"]'),
      text: (row.querySelector('[data-part="md"]')?.textContent ?? '').trim(),
      copy: row.querySelectorAll('[data-part="msg-copy"]').length,
    }));
    host.remove();
    return rows;
  }, steps);

test.beforeEach(async ({ page }) => {
  await login(page);
});

test('deltas stream into one bubble, and the finished message takes that bubble over', async ({ page }) => {
  const live = await play(page, [['delta', 'm1', 'Hel'], ['delta', 'm1', 'lo'], ['settle']]);
  expect(live).toEqual([{ streaming: true, text: 'Hello', copy: 0 }]);
  const done = await play(page, [['delta', 'm1', 'Hel'], ['delta', 'm1', 'lo'], ['message', 'm1', 'Hello there'], ['settle']]);
  expect(done).toEqual([{ streaming: false, text: 'Hello there', copy: 1 }]);
});

test('the finished message waits until the buffered text has run out', async ({ page }) => {
  const long = 'word '.repeat(200);
  const before = await play(page, [
    ['delta', 'm1', long],
    ['message', 'm1', 'done'],
  ]);
  expect(before).toHaveLength(1);
  expect(before[0]?.streaming).toBe(true);
  const after = await play(page, [['delta', 'm1', long], ['message', 'm1', 'done'], ['settle']]);
  expect(after).toEqual([{ streaming: false, text: 'done', copy: 1 }]);
});

test('a delta held back while the history loaded adds no second bubble', async ({ page }) => {
  const rows = await play(page, [['history', 'm1', 'Hello there'], ['delta', 'm1', 'Hello'], ['message', 'm1', 'Hello there'], ['settle']]);
  expect(rows).toEqual([{ streaming: false, text: 'Hello there', copy: 1 }]);
});

test('two replies streaming at once each end in their own bubble', async ({ page }) => {
  const half = await play(page, [['delta', 'm1', 'one'], ['delta', 'm2', 'two'], ['message', 'm2', 'second'], ['settle']]);
  expect(half).toEqual([
    { streaming: true, text: 'one', copy: 0 },
    { streaming: false, text: 'second', copy: 1 },
  ]);
  const both = await play(page, [
    ['delta', 'm1', 'one'],
    ['delta', 'm2', 'two'],
    ['message', 'm2', 'second'],
    ['message', 'm1', 'first'],
    ['settle'],
  ]);
  expect(both).toEqual([
    { streaming: false, text: 'first', copy: 1 },
    { streaming: false, text: 'second', copy: 1 },
  ]);
});

test('after a reset the same message streams again from the start', async ({ page }) => {
  const rows = await play(page, [['history', 'm1', 'old'], ['reset'], ['delta', 'm1', 'new'], ['settle']]);
  expect(rows.at(-1)).toEqual({ streaming: true, text: 'new', copy: 0 });
});
