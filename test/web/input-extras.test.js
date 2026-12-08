import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { bothKinds, fake, fakeDom, loadTranslations, profile } from './helpers.js';

const { el } = fakeDom();
const { takesImages } = await import('../../web/core/accounts-data.js');
const { attachInputExtras } = await import('../../web/components/session/input-extras.js');
const { t } = await import('../../web/core/ui.js');
before(() => loadTranslations('en'));

/** @type {PastedImage} */
const image = { mediaType: 'image/png', data: 'AAAA', url: 'blob:one' };

test('an account takes images when the daemon says so; one not loaded yet counts as one that does', () => {
  assert.equal(takesImages(profile({ type: 'chatgpt', images: true })), true);
  assert.equal(takesImages(profile({ type: 'claude', images: false, kinds: bothKinds(false) })), false);
  assert.equal(takesImages(null), true);
});

test('images follow the session kind and the model; a daemon without kinds still says it with `images`', () => {
  const api = profile({
    type: 'api',
    images: true,
    kinds: { chat: { ok: true, images: true }, code: { ok: true, images: false } },
  });
  assert.equal(takesImages(api, null, 'chat'), true);
  assert.equal(takesImages(api, null, 'code'), false, 'Codex takes no images');
  assert.equal(takesImages(api, { kinds: bothKinds(false) }, 'chat'), false, 'a model without vision');
  assert.equal(takesImages(api), true, 'no kind: either one');
  const old = { type: /** @type {ProfileType} */ ('claude'), images: false };
  assert.equal(takesImages(old, null, 'code'), false);
});

test('images in the field for an account that refuses them come with a warning and are left out of the message', () => {
  let takes = false;
  const thumbs = el('div');
  const ta = /** @type {HTMLTextAreaElement} */ (el('textarea'));
  const extras = attachInputExtras({ ta, box: el('div'), thumbs, suggest: el('div'), takesImages: () => takes });
  const warnings = () => fake(thumbs).parts('composer-images-warning');
  assert.equal(warnings().length, 0, 'nothing to warn about without images');
  extras.restoreImages([image]);
  assert.deepEqual(
    warnings().map((w) => w.textContent),
    [t('session.composer.imagesIgnored')],
  );
  assert.equal(fake(thumbs).parts('composer-image').length, 1, 'the image itself stays in the field');
  assert.equal(extras.hasImages(), false, 'an image that is left out does not make a message');
  assert.deepEqual(extras.payload([image]), []);

  takes = true;
  extras.repaintImages();
  assert.equal(warnings().length, 0);
  assert.equal(extras.hasImages(), true);
  assert.deepEqual(extras.payload([image]), [{ mediaType: 'image/png', data: 'AAAA' }]);
  takes = false;
  extras.repaintImages();
  assert.equal(warnings().length, 1);
  extras.takeImages();
  assert.equal(warnings().length, 0);
});

/**
 * Pastes files into a field and waits until they are handled.
 * @param {HTMLTextAreaElement} ta
 * @param {File[]} files
 */
async function paste(ta, files) {
  for (const fn of fake(ta).listeners.paste ?? []) fn({ clipboardData: { files }, preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 5));
}

test('an image that is too large is left out, and the field says which', async () => {
  const thumbs = el('div');
  const ta = /** @type {HTMLTextAreaElement} */ (el('textarea'));
  ta.focus = () => {};
  attachInputExtras({ ta, box: el('div'), thumbs, suggest: el('div') });
  await paste(ta, [new File([new Uint8Array(5_000_001)], 'huge.png', { type: 'image/png' })]);
  const [warning] = fake(thumbs).parts('composer-images-warning');
  assert.equal(warning?.textContent, t('session.composer.imagesSkipped', { names: 'huge.png' }));
  assert.equal(warning?.attributes.role, 'alert');
  assert.equal(thumbs.hidden, false, 'the message shows without any image in the field');
  assert.equal(fake(thumbs).parts('composer-image').length, 0);
});

test('images beyond the most a message takes are left out, and the field says so', async () => {
  const thumbs = el('div');
  const ta = /** @type {HTMLTextAreaElement} */ (el('textarea'));
  ta.focus = () => {};
  const extras = attachInputExtras({ ta, box: el('div'), thumbs, suggest: el('div') });
  extras.restoreImages(Array.from({ length: 8 }, () => ({ ...image })));
  await paste(ta, [new File(['x'], 'ninth.png', { type: 'image/png' })]);
  assert.deepEqual(
    fake(thumbs)
      .parts('composer-images-warning')
      .map((w) => w.textContent),
    [t('session.composer.imagesMax', { max: 8 })],
  );
  extras.takeImages();
  assert.equal(fake(thumbs).parts('composer-images-warning').length, 0, 'sending clears the message');
});

test('images put back after a failed send come before the ones added meanwhile', () => {
  const thumbs = el('div');
  const ta = /** @type {HTMLTextAreaElement} */ (el('textarea'));
  const extras = attachInputExtras({ ta, box: el('div'), thumbs, suggest: el('div') });
  const later = { ...image, url: 'blob:later' };
  extras.restoreImages([later]);
  extras.restoreImages([image]);
  assert.deepEqual(
    extras.takeImages().map((im) => im.url),
    ['blob:one', 'blob:later'],
  );
});
