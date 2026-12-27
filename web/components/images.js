// Route /images: describe a picture or give one to change, and see everything that was made.

import { confirmDialog } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { elapsed } from '../core/format.js';
import { fileToImage, imageSrc, isImageFile, loadWhenNear, openLightbox } from '../core/images.js';
import { emptyState, joinMeta, pageError, pageShell } from '../core/page.js';
import { selectField } from '../core/select.js';
import { h, icon, t } from '../core/ui.js';
import { imageModels } from './image-models.js';

/** The daemon's own default is square. */
const SHAPES = /** @type {const} */ ({ square: {}, wide: { width: 1216, height: 832 }, tall: { width: 832, height: 1216 } });
/** @typedef {keyof typeof SHAPES} Shape */
/** The reference a picture is fetched by (see setImageFetcher in app.js). @param {string} id */
const refOf = (id) => `picture:${id}`;

/** Saves it as PNG, which every program opens. @param {Picture} p @param {string} src */
async function savePicture(p, src) {
  const img = new Image();
  img.src = src;
  await img.decode();
  const c = document.createElement('canvas');
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  c.getContext('2d')?.drawImage(img, 0, 0);
  const blob = await /** @type {Promise<Blob | null>} */ (new Promise((r) => c.toBlob(r, 'image/png')));
  if (!blob) throw new Error(t('images.failed'));
  const url = URL.createObjectURL(blob);
  const name = p.prompt
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);
  h('a', { href: url, download: `${name || 'ezai'}.png` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** @type {View} */
export function imagesView(_params, outlet, ctx) {
  const { client } = ctx;
  let alive = true;
  /** @type {ImageStatus | null} */
  let status = null;
  /** @type {{ from?: string, source?: string } | null} the picture to change */
  let source = null;

  const error = pageError();
  const input = h('textarea', {
    'data-part': 'composer-input',
    rows: 2,
    maxlength: 4000,
    placeholder: t('images.describe'),
    'aria-label': t('images.describe'),
    oninput: () => sync(),
    onkeydown: (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      make();
    },
  });
  const sourceBox = h('div', { 'data-part': 'composer-images', hidden: true });
  const file = h('input', {
    type: 'file',
    accept: 'image/png,image/jpeg,image/webp',
    hidden: true,
    'data-part': 'images-file',
    onchange: () => {
      take(file.files?.[0]);
      file.value = '';
    },
  });
  const attach = h(
    'button',
    {
      class: 'ez-pill',
      type: 'button',
      'data-part': 'composer-attach',
      'aria-label': t('images.addPicture'),
      title: t('images.addPicture'),
      onclick: () => file.click(),
    },
    icon('image'),
  );
  const shape = selectField({
    variant: 'chip',
    options: Object.keys(SHAPES).map((value) => ({ value, label: t(`images.shapes.${value}`) })),
    value: 'square',
    'data-part': 'images-shape',
    'aria-label': t('images.shape'),
  });
  const model = selectField({
    variant: 'chip',
    options: [],
    'data-part': 'images-model',
    'aria-label': t('images.model'),
    onchange: () => {
      client.request('images.set', { model: model.value }).catch((e) => {
        error.textContent = errText(e);
      });
    },
  });
  const send = h(
    'button',
    {
      class: 'ez-btn',
      'data-variant': 'primary',
      type: 'button',
      'data-part': 'composer-send',
      'aria-label': t('images.make'),
      title: t('images.make'),
      onclick: () => make(),
    },
    icon('arrowUp'),
  );
  const box = h(
    'div',
    {
      'data-part': 'composer-box',
      onclick: (e) => {
        if (e.target === e.currentTarget) input.focus();
      },
      ondragover: (e) => {
        if (attach.hidden || !e.dataTransfer?.types.includes('Files')) return;
        e.preventDefault();
        box.dataset.drop = 'true';
      },
      ondragleave: () => {
        delete box.dataset.drop;
      },
      ondrop: (e) => {
        delete box.dataset.drop;
        if (attach.hidden) return;
        e.preventDefault();
        take([...(e.dataTransfer?.files ?? [])].find(isImageFile));
      },
      onpaste: (e) => {
        const pasted = [...(e.clipboardData?.files ?? [])].find(isImageFile);
        if (!pasted || attach.hidden) return;
        e.preventDefault();
        take(pasted);
      },
    },
    sourceBox,
    input,
    h('div', { 'data-part': 'composer-row' }, attach, file, shape, model, send),
  );

  const setup = imageModels({ client, shown: (s) => s.models.filter((m) => m.id === s.download?.id || m === s.models[0]).slice(-1) });
  const setupBox = h(
    'section',
    { 'data-part': 'images-setup', hidden: true },
    setup.el,
    h(
      'a',
      { class: 'ez-btn', 'data-variant': 'ghost', href: '#/models?kind=images', 'data-part': 'images-more-models' },
      t('images.moreModels'),
    ),
  );
  const gallery = h('ul', { 'data-part': 'gallery' });
  const empty = emptyState(t('images.none'), { key: 'images' });
  empty.hidden = true;
  const more = h(
    'button',
    { class: 'ez-btn', type: 'button', 'data-part': 'images-more', hidden: true, onclick: () => loadPage() },
    t('images.older'),
  );

  /** @type {Map<string, HTMLLIElement>} */
  const tiles = new Map();
  /** @type {string | null} the oldest picture shown */
  let oldest = null;

  const sync = () => {
    send.disabled = !input.value.trim() || !status?.model;
    empty.hidden = tiles.size > 0 || !status?.model;
  };

  /** @param {{ from?: string, source?: string } | null} next @param {string} [src] */
  function setSource(next, src = '') {
    source = next;
    sourceBox.hidden = !next;
    shape.hidden = !!next;
    input.placeholder = t(next ? 'images.change' : 'images.describe');
    input.setAttribute('aria-label', input.placeholder);
    sourceBox.replaceChildren(
      ...(next
        ? [
            h(
              'div',
              { 'data-part': 'composer-image' },
              h('img', { src, alt: t('images.source') }),
              h('button', { type: 'button', 'aria-label': t('images.removeSource'), onclick: () => setSource(null) }, '×'),
            ),
          ]
        : []),
    );
    if (next) input.focus();
  }

  /** @param {File | undefined} f */
  async function take(f) {
    if (!f) return;
    error.textContent = '';
    try {
      const im = await fileToImage(f);
      URL.revokeObjectURL(im.url);
      if (alive) setSource({ source: im.data }, imageSrc(im));
    } catch (e) {
      error.textContent = errText(e);
    }
  }

  async function make() {
    const prompt = input.value.trim();
    if (!prompt || send.disabled) return;
    error.textContent = '';
    send.disabled = true;
    try {
      onJob(await client.request('images.make', { prompt, ...(source ?? SHAPES[/** @type {Shape} */ (shape.value)]) }));
      input.value = '';
      setSource(null);
    } catch (e) {
      error.textContent = errText(e);
    }
    sync();
  }

  /** @param {{ id: string, width: number, height: number }} p @param {string} kind @param {...HChild} nodes */
  const tile = (p, kind, ...nodes) =>
    h('li', { 'data-part': 'tile', 'data-id': p.id, 'data-kind': kind, style: `--ratio: ${(p.width / p.height).toFixed(4)}` }, nodes);

  /** @param {Picture} p */
  function pictureTile(p) {
    const img = h('img', { alt: p.prompt, width: p.width, height: p.height });
    loadWhenNear(img, refOf(p.id));
    return tile(
      p,
      'picture',
      h(
        'button',
        { type: 'button', 'data-part': 'tile-open', 'aria-label': `${t('images.open')}: ${p.prompt}`, onclick: () => openPicture(p, img) },
        img,
      ),
    );
  }

  /** @param {ImageJob} j */
  function jobTile(j) {
    const text =
      j.state === 'failed'
        ? (j.error ?? t('images.failed'))
        : j.state === 'drawing'
          ? t('images.step', { n: (j.step ?? 0) + 1, total: j.steps })
          : t(`images.states.${j.state}`);
    const over = j.state === 'failed';
    return tile(
      j,
      over ? 'failed' : 'job',
      j.preview ? h('img', { src: `data:image/png;base64,${j.preview}`, alt: '' }) : null,
      h(
        'div',
        { 'data-part': 'tile-bar' },
        h('span', { 'data-part': 'tile-state', role: 'status' }, text),
        h(
          'button',
          {
            class: 'ez-btn',
            'data-variant': 'ghost',
            'data-size': 'icon',
            type: 'button',
            'data-part': 'tile-stop',
            'aria-label': `${t(over ? 'common.close' : 'common.cancel')}: ${j.prompt}`,
            onclick: () => (over ? drop(j.id) : client.request('images.cancel', { id: j.id }).catch(() => {})),
          },
          icon('x'),
        ),
      ),
    );
  }

  /** @param {string} id */
  const drop = (id) => {
    tiles.get(id)?.remove();
    tiles.delete(id);
    sync();
  };
  /** @param {string} id @param {HTMLLIElement} el */
  const put = (id, el) => {
    const old = tiles.get(id);
    const focused = old?.contains(document.activeElement);
    if (old) old.replaceWith(el);
    else gallery.prepend(el);
    tiles.set(id, el);
    if (focused) /** @type {HTMLElement | null} */ (el.querySelector('button'))?.focus();
    sync();
  };

  /** @param {ImageJob} j */
  function onJob(j) {
    if (!alive) return;
    if (j.state === 'cancelled') return drop(j.id);
    if (j.picture) return put(j.id, pictureTile(j.picture));
    if (tiles.get(j.id)?.dataset.kind === 'picture') return;
    put(j.id, jobTile(j));
  }

  /** @param {Picture} p @param {HTMLImageElement} img */
  function openPicture(p, img) {
    if (!img.src) return;
    const bar = h('div', { 'data-part': 'picture-bar' });
    const close = openLightbox(img.src, { bar, label: p.prompt });
    /** @param {string} part @param {IconName} name @param {string} label @param {() => void} onclick */
    const button = (part, name, label, onclick) =>
      h('button', { class: 'ez-btn', type: 'button', 'data-part': part, onclick }, icon(name), label);
    const canEdit = status?.models.some((m) => m.id === status?.model && m.edits);
    bar.append(
      h('p', { 'data-part': 'picture-prompt' }, p.prompt),
      h('p', { 'data-part': 'picture-meta' }, joinMeta([p.model, `${p.width} x ${p.height}`, elapsed(Math.round(p.seconds))])),
      h(
        'div',
        { 'data-part': 'picture-actions' },
        canEdit
          ? button('picture-edit', 'edit', t('images.edit'), () => {
              close();
              setSource({ from: p.id }, img.src);
              outlet.scrollTop = 0;
            })
          : null,
        button('picture-save', 'download', t('images.save'), () => {
          savePicture(p, img.src).catch((e) => {
            close();
            error.textContent = errText(e);
          });
        }),
        button('picture-delete', 'trash', t('models.delete'), async () => {
          close();
          const yes = await confirmDialog({
            title: t('images.deleteTitle'),
            message: p.prompt,
            confirmLabel: t('models.delete'),
            danger: true,
          });
          if (!yes) return;
          try {
            await client.request('images.delete', { id: p.id });
          } catch (e) {
            error.textContent = errText(e);
          }
        }),
      ),
    );
  }

  /** @param {ImageStatus} s */
  function onStatus(s) {
    if (!alive) return;
    status = s;
    const ready = s.model !== null;
    setupBox.hidden = ready;
    box.hidden = !ready;
    if (!ready) setup.update(s);
    const installed = s.models.filter((m) => m.installed);
    model.setOptions(installed.map((m) => ({ value: m.id, label: m.name })));
    model.value = s.model ?? '';
    model.hidden = installed.length < 2;
    attach.hidden = !installed.find((m) => m.id === s.model)?.edits;
    if (attach.hidden && source) setSource(null);
    sync();
  }

  async function loadPage() {
    more.disabled = true;
    try {
      const r = await client.request('images.list', oldest ? { before: oldest } : {});
      if (!alive) return;
      if (!oldest) for (const j of r.jobs) onJob(j);
      for (const p of r.pictures) {
        oldest = p.id;
        if (tiles.has(p.id)) continue;
        const el = pictureTile(p);
        tiles.set(p.id, el);
        gallery.append(el);
      }
      more.hidden = !r.more;
    } catch (e) {
      error.textContent = errText(e);
    }
    more.disabled = false;
    sync();
  }
  async function refresh() {
    try {
      onStatus(await client.request('images.status'));
    } catch (e) {
      error.textContent = errText(e);
    }
    oldest = null;
    await loadPage();
  }

  const offs = [
    client.on('images.job', onJob),
    client.on('images.updated', (e) => onStatus(e.status)),
    client.on('images.deleted', (e) => drop(e.id)),
    client.on('reconnected', () => {
      // what was being made may have ended meanwhile
      for (const [id, el] of [...tiles]) if (el.dataset.kind === 'job') drop(id);
      refresh();
    }),
  ];
  box.hidden = true;
  model.hidden = true;
  sync();
  refresh();
  const page = pageShell(ctx, { key: 'images', title: t('nav.images') });
  page.append(error, setupBox, box, empty, gallery, more);
  outlet.append(page);
  return () => {
    alive = false;
    for (const off of offs) off();
  };
}
