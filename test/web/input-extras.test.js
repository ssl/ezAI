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
  extras.restore({ images: [image], files: [] });
  assert.deepEqual(
    warnings().map((w) => w.textContent),
    [t('session.composer.imagesIgnored')],
  );
  assert.equal(fake(thumbs).parts('composer-image').length, 1, 'the image itself stays in the field');
  assert.equal(extras.hasAttachments(), false, 'an image that is left out does not make a message');
  assert.deepEqual(extras.payload([image]), []);

  takes = true;
  extras.repaint();
  assert.equal(warnings().length, 0);
  assert.equal(extras.hasAttachments(), true);
  assert.deepEqual(extras.payload([image]), [{ mediaType: 'image/png', data: 'AAAA' }]);
  takes = false;
  extras.repaint();
  assert.equal(warnings().length, 1);
  extras.take();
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
  extras.restore({ images: Array.from({ length: 8 }, () => ({ ...image })), files: [] });
  await paste(ta, [new File(['x'], 'ninth.png', { type: 'image/png' })]);
  assert.deepEqual(
    fake(thumbs)
      .parts('composer-images-warning')
      .map((w) => w.textContent),
    [t('session.composer.imagesMax', { max: 8 })],
  );
  extras.take();
  assert.equal(fake(thumbs).parts('composer-images-warning').length, 0, 'sending clears the message');
});

test('images put back after a failed send come before the ones added meanwhile', () => {
  const thumbs = el('div');
  const ta = /** @type {HTMLTextAreaElement} */ (el('textarea'));
  const extras = attachInputExtras({ ta, box: el('div'), thumbs, suggest: el('div') });
  const later = { ...image, url: 'blob:later' };
  extras.restore({ images: [later], files: [] });
  extras.restore({ images: [image], files: [] });
  assert.deepEqual(
    extras.take().images.map((im) => im.url),
    ['blob:one', 'blob:later'],
  );
});

/** @param {Partial<Attachment>} a @returns {Attachment} */
const attachment = (a) => ({ name: 'a.txt', size: 1, mediaType: 'text/plain', text: true, ...a });

test('any other file becomes a chip with its name and size, and its button takes it out', async () => {
  const thumbs = el('div');
  const ta = /** @type {HTMLTextAreaElement} */ (el('textarea'));
  ta.focus = () => {};
  const extras = attachInputExtras({ ta, box: el('div'), thumbs, suggest: el('div') });
  await paste(ta, [new File(['%PDF'], 'spec.pdf', { type: 'application/pdf' }), new File(['hi'], 'notes.md', { type: '' })]);
  const chips = () => fake(thumbs).parts('composer-attachment');
  assert.deepEqual(
    chips().map((c) => c.textContent),
    ['spec.pdf4 B×', 'notes.md2 B×'],
  );
  assert.equal(extras.hasAttachments(), true);
  const remove = fake(chips()[0])
    .all()
    .find((n) => n.tagName === 'button');
  remove?.listeners.click?.[0]?.({});
  assert.deepEqual(
    chips().map((c) => c.attributes.title),
    ['notes.md'],
  );
  const { files } = extras.take();
  assert.deepEqual(
    files.map((a) => [a.name, a.size, a.text]),
    [['notes.md', 2, true]],
  );
});

test('a chat takes small text files only: the others stay with a warning and are left out of the message', async () => {
  /** @type {SessionKind} */
  let kind = 'chat';
  const thumbs = el('div');
  const ta = /** @type {HTMLTextAreaElement} */ (el('textarea'));
  ta.focus = () => {};
  const extras = attachInputExtras({ ta, box: el('div'), thumbs, suggest: el('div'), kind: () => kind });
  await paste(ta, [new File([new Uint8Array([0, 1, 2])], 'data.bin'), new File(['x'.repeat(100 * 1024 + 1)], 'big.txt')]);
  const warnings = () => fake(thumbs).parts('composer-images-warning');
  assert.deepEqual(
    warnings().map((w) => w.textContent),
    [t('session.composer.filesIgnored', { max: '100 KB', names: 'data.bin, big.txt' })],
  );
  assert.deepEqual(
    fake(thumbs)
      .parts('composer-attachment')
      .map((c) => c.attributes['data-refused']),
    ['true', 'true'],
  );
  assert.equal(extras.hasAttachments(), false);
  await paste(ta, [new File(['hello'], 'notes.txt')]);
  assert.equal(extras.hasAttachments(), true);
  const sent = extras.take();
  assert.deepEqual(
    extras.usable(sent.files).map((a) => a.name),
    ['notes.txt'],
  );
  kind = 'code';
  assert.equal(extras.usable(sent.files).length, 3);
});

test('files too large, beyond the most a message takes or over the total are left out, and the field says which', async () => {
  const thumbs = el('div');
  const ta = /** @type {HTMLTextAreaElement} */ (el('textarea'));
  ta.focus = () => {};
  const extras = attachInputExtras({ ta, box: el('div'), thumbs, suggest: el('div') });
  const sized = (/** @type {number} */ n, /** @type {string} */ name) => {
    const f = new File([], name);
    Object.defineProperty(f, 'size', { value: n });
    return f;
  };
  const MB = 1024 * 1024;
  extras.restore({ images: [], files: [attachment({ name: 'one', size: 20 * MB }), attachment({ name: 'two', size: 20 * MB })] });
  await paste(ta, [sized(26 * MB, 'huge.zip'), sized(20 * MB, 'third.zip')]);
  assert.deepEqual(
    fake(thumbs)
      .parts('composer-images-warning')
      .map((w) => w.textContent),
    [
      `${t('session.composer.filesTooLarge', { max: '25 MB', names: 'huge.zip' })} ${t('session.composer.filesTotal', { max: '50 MB', names: 'third.zip' })}`,
    ],
  );
  assert.equal(fake(thumbs).parts('composer-attachment').length, 2);
  extras.take();
  extras.restore({ images: [], files: Array.from({ length: 10 }, (_, i) => attachment({ name: `f${i}` })) });
  await paste(ta, [new File(['x'], 'eleventh.txt')]);
  assert.deepEqual(
    fake(thumbs)
      .parts('composer-images-warning')
      .map((w) => w.textContent),
    [t('session.composer.filesMax', { max: 10 })],
  );
});

test('files put back after a failed send come before the ones added meanwhile', () => {
  const extras = attachInputExtras({
    ta: /** @type {HTMLTextAreaElement} */ (el('textarea')),
    box: el('div'),
    thumbs: el('div'),
    suggest: el('div'),
  });
  extras.restore({ images: [], files: [attachment({ name: 'later' })] });
  extras.restore({ images: [], files: [attachment({ name: 'first' })] });
  assert.deepEqual(
    extras.take().files.map((a) => a.name),
    ['first', 'later'],
  );
});
