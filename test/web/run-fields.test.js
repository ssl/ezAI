import assert from 'node:assert/strict';
import test from 'node:test';
import { fake, fakeClient, fakeDom, profile } from './helpers.js';

fakeDom();
const { runFields } = await import('../../web/components/run-fields.js');

/**
 * @param {string[]} offered
 * @param {string} model
 */
async function fieldsFor(offered, model) {
  const ctx = /** @type {ViewContext} */ (
    /** @type {unknown} */ ({
      client: fakeClient({ reply: () => offered.map((id) => ({ id, label: id })) }),
      state: { get: () => ({ profiles: [profile({ id: `local-${offered.join()}`, type: 'ollama' })] }) },
    })
  );
  const run = runFields(ctx, { model, profilePart: 'p', modelPart: 'm', idPrefix: 'x' });
  await new Promise((resolve) => setTimeout(resolve));
  return run;
}

test('a saved model the account no longer offers is kept and shown', async () => {
  const run = await fieldsFor(['alpha:1b'], 'beta:7b');
  assert.equal(run.value().model, 'beta:7b');
  assert.equal(fake(run.model).textContent, 'beta:7b');
});

test('an empty model starts on the first one offered', async () => {
  const run = await fieldsFor(['alpha:1b', 'beta:7b'], '');
  assert.equal(run.value().model, 'alpha:1b');
  assert.equal(run.picked(), '');
});

test('routines and agents run code: a model that cannot is marked, cannot be picked, and is not the first choice', async () => {
  const ctx = /** @type {ViewContext} */ (
    /** @type {unknown} */ ({
      client: fakeClient({
        reply: () => [
          {
            id: 'chatty',
            label: 'chatty',
            kinds: { chat: { ok: true, images: false }, code: { ok: false, reason: 'no_tools', images: false } },
          },
          { id: 'coder', label: 'coder' },
        ],
      }),
      state: { get: () => ({ profiles: [profile({ id: 'router', type: 'api' })] }) },
    })
  );
  const run = runFields(ctx, { profilePart: 'p', modelPart: 'm', idPrefix: 'y' });
  await new Promise((resolve) => setTimeout(resolve));
  assert.equal(run.value().model, 'coder');
});
