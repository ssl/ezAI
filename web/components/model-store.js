// The store on the Models page: library models with how they fit this computer, filtered by use, fit and name.

import { errText } from '../core/errors.js';
import { fmtBytes, fmtDownload, fmtMemory, fmtNumber, fmtTokens } from '../core/format.js';
import { joinMeta, listRow, rowIcon, rowList } from '../core/page.js';
import { keepFocus } from '../core/refocus.js';
import { h, t } from '../core/ui.js';

const USES = /** @type {const} */ (['all', 'chat', 'code', 'vision', 'small']);
/** @typedef {typeof USES[number]} UseFilter */
/** @type {Record<ModelFit, string | null>} */
const TONE = { runs: 'success', tight: 'warning', too_big: 'danger', no_space: 'danger', unknown: null };
/** @type {Record<ModelFit, number>} */
const RANK = { runs: 0, tight: 1, unknown: 1, too_big: 2, no_space: 3 };

/** @typedef {import('../../protocol/index.ts').ModelFit} ModelFit */

/** '752.39M' as 752M, '20.9B' as it is. @param {string} p */
const paramText = (p) => {
  const m = /^([\d.]+)([MB])$/.exec(p);
  return m ? `${fmtNumber(Number(m[1]), { maximumFractionDigits: m[2] === 'M' ? 0 : 1 })}${m[2]}` : p;
};
/** Ollama lists a model pulled without a tag as `:latest`. @param {string} n */
const fullName = (n) => (n.includes(':') ? n : `${n}:latest`);

/**
 * Whether `m` passes the filters.
 * @param {StoreModel} m
 * @param {{ use: UseFilter, fit: boolean, q: string }} f
 */
function shows(m, f) {
  if (f.fit && m.fit !== 'runs') return false;
  if (f.use === 'vision' ? !m.capabilities.includes('vision') : f.use !== 'all' && !m.uses.includes(f.use)) return false;
  const q = f.q.trim().toLowerCase();
  return !q || m.name.includes(q) || m.family.includes(q);
}

/** The filters in the address, so a reload or a link keeps them. */
function readFilters() {
  const p = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const use = /** @type {UseFilter} */ (p.get('use') ?? 'all');
  return { use: USES.includes(use) ? use : 'all', fit: p.get('fit') === '1', q: (p.get('q') ?? '').slice(0, 100) };
}
/** @param {{ use: UseFilter, fit: boolean, q: string }} f */
function writeFilters(f) {
  const p = new URLSearchParams();
  if (f.use !== 'all') p.set('use', f.use);
  if (f.fit) p.set('fit', '1');
  if (f.q.trim()) p.set('q', f.q.trim());
  const path = location.hash.replace(/^#/, '').split('?')[0];
  const qs = p.toString();
  history.replaceState(history.state, '', `#${path}${qs ? `?${qs}` : ''}`);
}

/**
 * @param {{ client: ViewContext['client'], pull: (name: string) => Promise<void> }} o `pull` starts a download and throws what failed
 */
export function modelStore({ client, pull }) {
  const f = readFilters();
  /** @type {ModelCatalogResult | null} */
  let cat = null;
  /** @type {Set<string>} */
  let installed = new Set();
  /** @type {Map<string, string>} model name -> progress text while it downloads */
  const pulling = new Map();
  let loading = false;

  const hw = h('p', { 'data-part': 'store-hardware' });
  const search = h('input', {
    class: 'ez-input',
    type: 'search',
    'data-part': 'store-search',
    placeholder: t('models.store.search'),
    'aria-label': t('models.store.search'),
    autocomplete: 'off',
    spellcheck: 'false',
    maxlength: 100,
    value: f.q,
    oninput: () => {
      f.q = search.value;
      changed();
    },
  });
  const useGroup = h(
    'div',
    { 'data-part': 'store-use', role: 'group', 'aria-label': t('models.store.use') },
    USES.map((u) =>
      h(
        'button',
        {
          class: 'ez-pill',
          type: 'button',
          'data-value': u,
          onclick: () => {
            f.use = u;
            changed();
          },
        },
        t(`models.store.uses.${u}`),
      ),
    ),
  );
  const fitToggle = h(
    'button',
    {
      class: 'ez-pill',
      type: 'button',
      'data-part': 'store-fit',
      onclick: () => {
        f.fit = !f.fit;
        changed();
      },
    },
    t('models.store.runsHere'),
  );
  const picksBox = h('div', { 'data-part': 'store-picks', hidden: true });
  const list = h('div', { 'data-part': 'store-body' }, h('p', { class: 'ez-faint' }, t('common.loading')));
  const msg = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'store-error' });
  const el = h(
    'section',
    { 'data-part': 'page-section', 'data-section': 'store', hidden: true },
    h('div', { 'data-part': 'section-head' }, h('h2', {}, t('models.store.title')), hw),
    picksBox,
    h('div', { 'data-part': 'store-filters' }, search, useGroup, fitToggle),
    msg,
    list,
  );

  function changed() {
    writeFilters(f);
    draw();
  }

  /**
   * @param {StoreModel} m
   * @param {string} part
   */
  function row(m, part) {
    const have = installed.has(fullName(m.name));
    const busy = pulling.get(m.name);
    const blocked = m.fit === 'too_big' || m.fit === 'no_space';
    const get = h(
      'button',
      {
        class: 'ez-btn',
        type: 'button',
        'data-part': 'store-get',
        disabled: have || busy !== undefined || blocked,
        'aria-label': `${t('models.pull')}: ${m.name}`,
        onclick: async () => {
          msg.textContent = '';
          get.disabled = true;
          try {
            await pull(m.name);
          } catch (e) {
            msg.textContent = errText(e);
            get.disabled = false;
          }
        },
      },
      have ? t('models.store.installed') : (busy ?? t('models.pull')),
    );
    if (have) get.removeAttribute('aria-label');
    const fit =
      m.fit === 'unknown'
        ? null
        : h('span', { class: 'ez-badge', 'data-tone': TONE[m.fit], 'data-part': 'store-fit-state' }, t(`models.store.fit.${m.fit}`));
    return listRow({
      part,
      tag: 'div',
      attrs: { 'data-model': m.name, 'data-fit': m.fit, 'data-installed': String(have) },
      lead: rowIcon(m.uses.includes('code') ? 'code' : m.uses.includes('chat') ? 'chat' : 'cpu'),
      title: h('strong', { 'data-part': 'store-name' }, m.name),
      detail: h(
        'p',
        { 'data-part': 'store-tags' },
        m.capabilities.map((c) => h('span', { class: 'ez-badge', 'data-part': 'store-cap' }, t(`models.store.caps.${c}`))),
      ),
      meta: h(
        'p',
        {},
        joinMeta([
          m.params ? paramText(m.params) : null,
          h('span', { 'data-part': 'store-size' }, fmtDownload(m.size, m.sizeMax)),
          m.context ? t('models.store.context', { n: fmtTokens(m.context) }) : null,
        ]),
      ),
      aside: fit,
      actions: [get],
    });
  }

  function draw() {
    for (const b of useGroup.querySelectorAll('button')) {
      const on = String(b.dataset.value === f.use);
      b.dataset.active = on;
      b.setAttribute('aria-pressed', on);
    }
    fitToggle.dataset.active = String(f.fit);
    fitToggle.setAttribute('aria-pressed', String(f.fit));
    if (!cat) return;
    const local = cat.local;
    fitToggle.hidden = !local;
    const hwInfo = cat.hardware;
    hw.textContent = local
      ? joinMeta([
          hwInfo.chip ?? null,
          t('models.store.memory', { size: fmtMemory(hwInfo.memory) }),
          hwInfo.gpus.length ? hwInfo.gpus.map((g) => `${g.name} ${fmtMemory(g.memory)}`).join(', ') : null,
          t('models.store.forModels', { size: fmtMemory(hwInfo.fast) }),
          hwInfo.diskFree === null ? null : t('models.store.free', { size: fmtBytes(hwInfo.diskFree) }),
        ]).join('')
      : '';
    el.dataset.source = cat.source;
    const byName = new Map(cat.models.map((m) => [m.name, m]));
    const picks = /** @type {const} */ (['chat', 'code', 'small'])
      .map((use) => ({ use, m: cat?.picks[use] ? byName.get(/** @type {string} */ (cat.picks[use])) : undefined }))
      .filter((p) => p.m);
    picksBox.hidden = !picks.length;
    keepFocus(picksBox, 'data-model', () =>
      picksBox.replaceChildren(
        h('h3', {}, t('models.store.picks')),
        rowList(
          'store-pick-list',
          ...picks.map(({ use, m }) => {
            const r = row(/** @type {StoreModel} */ (m), 'store-pick');
            r.setAttribute('data-use', use);
            r.querySelector('.ez-row-title')?.append(
              h('span', { class: 'ez-badge', 'data-tone': 'accent', 'data-part': 'store-pick-use' }, t(`models.store.uses.${use}`)),
            );
            return r;
          }),
        ),
      ),
    );
    const shown = cat.models
      .map((m, i) => ({ m, i }))
      .filter(({ m }) => shows(m, f))
      .sort((a, b) => RANK[a.m.fit] - RANK[b.m.fit] || a.i - b.i)
      .map(({ m }) => m);
    keepFocus(list, 'data-model', () =>
      list.replaceChildren(
        shown.length
          ? rowList('store-list', ...shown.map((m) => row(m, 'store-item')))
          : h('p', { class: 'ez-faint', 'data-part': 'store-empty' }, t('models.store.none')),
      ),
    );
  }

  async function load() {
    if (cat || loading) return;
    loading = true;
    msg.textContent = '';
    try {
      cat = await client.request('models.catalog');
      draw();
    } catch (e) {
      list.replaceChildren(
        h('button', { class: 'ez-btn', type: 'button', 'data-part': 'store-retry', onclick: () => load() }, t('common.retry')),
      );
      msg.textContent = errText(e);
    } finally {
      loading = false;
    }
  }
  draw();

  return {
    el,
    /** Shown while Ollama answers; the catalog is asked for the first time it shows. @param {boolean} v */
    show(v) {
      el.hidden = !v;
      if (v) load();
    },
    /** @param {LocalModel[]} models what is on disk */
    setInstalled(models) {
      installed = new Set(models.map((m) => fullName(m.name)));
      draw();
    },
    /** @param {ClientEvents['models.pull']} e */
    progress(e) {
      if (e.done) pulling.delete(e.name);
      else pulling.set(e.name, e.total ? `${Math.round(((e.completed ?? 0) / e.total) * 100)}%` : '…');
      draw();
    },
    /** The best models for this computer, to suggest by name. */
    picks: () => (cat ? [...new Set(Object.values(cat.picks))] : []),
  };
}
