import assert from 'node:assert/strict';
import test from 'node:test';
import { fake, fakeDom } from './helpers.js';

const { el } = fakeDom();
const { createOlderPages, nearTop, PAGE, windowParams } = await import('../../web/components/session/older-pages.js');

test('the first load asks for the newest page; a reload after a reconnect for everything from the oldest message shown; images by reference', () => {
  assert.deepEqual(windowParams('s1', null), { id: 's1', limit: PAGE, imageRefs: true });
  assert.deepEqual(windowParams('s1', 'm7'), { id: 's1', from: 'm7', imageRefs: true });
});

test('the next page is fetched within a screen of the top, at least 400 pixels', () => {
  assert.equal(nearTop({ scrollTop: 700, scrollHeight: 9000, clientHeight: 800 }), true);
  assert.equal(nearTop({ scrollTop: 900, scrollHeight: 9000, clientHeight: 800 }), false);
  assert.equal(nearTop({ scrollTop: 350, scrollHeight: 9000, clientHeight: 200 }), true);
  assert.equal(nearTop({ scrollTop: 450, scrollHeight: 9000, clientHeight: 200 }), false);
});

/**
 * A pager over a stand-in transcript with one subagent step parked, whose Task card never arrives.
 * @param {...MessagePage} answers what `sessions.messages` answers, one after the other
 */
function pager(...answers) {
  const messages = fake(el('div'));
  Object.assign(messages, { scrollTop: 0, clientHeight: 800 });
  const parked = fake(el('div'));
  const transcript = /** @type {import('../../web/components/session/transcript.js').Transcript} */ (
    /** @type {unknown} */ ({
      /** @param {{ id: string }[]} list */
      older: (list) => list.map(() => el('div')),
      unpark: () => (parked.parentNode ? [] : [parked]),
    })
  );
  const client = /** @type {Client} */ (/** @type {unknown} */ ({ request: async () => answers.shift() }));
  const pages = createOlderPages({
    client,
    id: 's1',
    messages: /** @type {HTMLElement} */ (/** @type {unknown} */ (messages)),
    transcript,
    keep: (change) => change(),
  });
  return { pages, messages, parked };
}
/** @param {string} id */
const message = (id) => /** @type {SessionMessage} */ (/** @type {unknown} */ ({ id }));

test('steps still parked are shown once the last older page is in, and not before', async () => {
  const { pages, messages, parked } = pager({ messages: [message('m3')], hasMore: true }, { messages: [message('m1')], hasMore: false });
  pages.reset({ messages: [message('m5')], hasMore: true });
  await pages.older();
  assert.equal(parked.parentNode, null);
  await pages.older();
  assert.equal(messages.childNodes.indexOf(parked), 1); // after the oldest page, before the newer ones
  assert.equal(messages.parts('history-more').length, 0);
});

test('a history that fits on one page shows the parked steps at once', () => {
  const { pages, messages, parked } = pager();
  pages.reset({ messages: [message('m1')], hasMore: false });
  assert.equal(messages.childNodes[0], parked);
});
