// Hugging Face inside the Models page: search, open a model, pick a build, download it.

import { errText } from '../core/errors.js';
import { fmtBytes, fmtNumber, fmtTokens } from '../core/format.js';
import { readQuery, writeQuery } from '../core/hash-query.js';
import { joinMeta, listRow, rowIcon, rowList } from '../core/page.js';
import { pillGroup } from '../core/pills.js';
import { selectField } from '../core/select.js';
import { h, t } from '../core/ui.js';
import { FIT_TONE } from './model-store.js';

const SORTS = /** @type {const} */ (['trending', 'downloads', 'new']);
const TYPING_MS = 350;

/** 27854794240 as 27.9B. @param {number} n */
const weights = (n) =>
  n >= 1e9 ? `${fmtNumber(n / 1e9, { maximumFractionDigits: 1 })}B` : `${fmtNumber(n / 1e6, { maximumFractionDigits: 0 })}M`;
/** @param {number} n */
const count = (n) => fmtNumber(n, { notation: 'compact', maximumFractionDigits: 1 });

/**
 * @param {{ client: ViewContext['client'], kind: HfKind, get: (repo: string, build: HfBuild) => Promise<void>, state: (repo: string, build: HfBuild) => string | null }} o
 *   `state` is what the button says instead of Download: installed, or how far it is
 */
export function hfStore({ client, kind, get, state }) {
  const asked = readQuery();
  let sort = SORTS.find((s) => s === asked.get('sort')) ?? 'trending';
  let seq = 0;
  let loaded = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let typing;
  /** @type {Map<string, () => void>} repo -> paints the button of its open row */
  const open = new Map();

  const search = h('input', {
    class: 'ez-input',
    type: 'search',
    'data-part': 'hf-search',
    placeholder: t('models.hf.search'),
    'aria-label': t('models.hf.search'),
    autocomplete: 'off',
    spellcheck: 'false',
    maxlength: 200,
    value: (asked.get('hq') ?? '').slice(0, 200),
    oninput: () => {
      clearTimeout(typing);
      typing = setTimeout(load, TYPING_MS);
    },
  });
  const sorts = pillGroup({
    part: 'hf-sort',
    label: t('models.hf.sort'),
    options: SORTS.map((value) => ({ value, label: t(`models.hf.sorts.${value}`) })),
    value: sort,
    onPick: (v) => {
      sort = v;
      load();
    },
  });
  const list = h('div', { 'data-part': 'store-body' });
  const msg = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'store-error' });
  const el = h('div', { 'data-part': 'hf-store' }, h('div', { 'data-part': 'store-filters' }, search, sorts), msg, list);

  /** @param {string} repo @param {HTMLElement} box */
  async function showBuilds(repo, box) {
    box.replaceChildren(h('p', { class: 'ez-faint' }, t('common.loading')));
    /** @type {HfBuilds} */
    let r;
    try {
      r = await client.request('models.hfBuilds', { kind, repo });
    } catch (e) {
      box.replaceChildren(h('p', { class: 'ez-error', role: 'alert' }, errText(e)));
      return;
    }
    const first = r.builds.find((b) => b.install === r.pick) ?? r.builds[0];
    if (!first || r.gated) {
      box.replaceChildren(
        h('p', { class: 'ez-faint' }, t(r.gated ? 'models.hf.gated' : r.split ? 'models.hf.split' : 'models.hf.noBuilds')),
      );
      return;
    }
    let build = first;
    const fit = h('span', { class: 'ez-badge', 'data-part': 'hf-fit' });
    const err = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'hf-error' });
    const pick = selectField({
      options: r.builds.map((b) => ({
        value: b.install,
        label: `${b.label}  ${fmtBytes(b.size)}`,
        disabled: b.fit === 'too_big' || b.fit === 'no_space',
      })),
      value: build.install,
      'data-part': 'hf-build',
      'aria-label': t('models.hf.build'),
      onchange: () => {
        build = r.builds.find((b) => b.install === pick.value) ?? build;
        paint();
      },
    });
    const button = h(
      'button',
      {
        class: 'ez-btn',
        'data-variant': 'primary',
        type: 'button',
        'data-part': 'hf-get',
        onclick: async () => {
          err.textContent = '';
          button.disabled = true;
          try {
            await get(repo, build);
          } catch (e) {
            err.textContent = errText(e);
          }
          paint();
        },
      },
      t('models.pull'),
    );
    const paint = () => {
      const now = state(repo, build);
      button.textContent = now ?? t('models.pull');
      button.disabled = now !== null || build.fit === 'too_big' || build.fit === 'no_space';
      fit.hidden = build.fit === 'unknown';
      if (build.fit !== 'unknown') fit.textContent = t(`models.store.fit.${build.fit}`);
      fit.dataset.tone = FIT_TONE[build.fit] ?? '';
    };
    paint();
    open.set(repo, paint);
    box.replaceChildren(
      h('div', { 'data-part': 'hf-choice' }, pick, fit, button),
      err,
      h(
        'a',
        { href: `https://huggingface.co/${repo}`, target: '_blank', rel: 'noopener noreferrer', 'data-part': 'hf-link' },
        `huggingface.co/${repo}`,
      ),
    );
  }

  /** @param {HfModel} m */
  function row(m) {
    const box = h('div', { 'data-part': 'hf-builds', hidden: true });
    const toggle = h(
      'button',
      {
        class: 'ez-btn',
        type: 'button',
        'data-part': 'hf-open',
        'aria-expanded': 'false',
        'aria-label': `${t('models.hf.open')}: ${m.repo}`,
        onclick: () => {
          box.hidden = !box.hidden;
          toggle.setAttribute('aria-expanded', String(!box.hidden));
          toggle.textContent = t(box.hidden ? 'models.hf.open' : 'common.close');
          if (box.hidden) open.delete(m.repo);
          else showBuilds(m.repo, box);
        },
      },
      t('models.hf.open'),
    );
    return listRow({
      part: 'hf-item',
      tag: 'div',
      attrs: { 'data-repo': m.repo },
      lead: rowIcon(kind === 'image' ? 'image' : 'cpu'),
      title: h('strong', { 'data-part': 'store-name' }, m.repo),
      meta: h(
        'p',
        {},
        joinMeta([
          m.family,
          m.params ? weights(m.params) : null,
          m.context ? t('models.store.context', { n: fmtTokens(m.context) }) : null,
          m.vision ? t('models.store.caps.vision') : null,
          t('models.hf.downloads', { n: count(m.downloads) }),
          m.license,
        ]),
      ),
      actions: [toggle],
      extra: box,
    });
  }

  async function load() {
    clearTimeout(typing);
    const mine = ++seq;
    loaded = true;
    const q = search.value.trim();
    writeQuery({ hq: q, sort: sort === 'trending' ? null : sort });
    msg.textContent = '';
    el.setAttribute('data-busy', 'true');
    if (!list.childElementCount) list.replaceChildren(h('p', { class: 'ez-faint' }, t('common.loading')));
    try {
      const found = await client.request('models.hfSearch', { kind, q, sort });
      if (mine !== seq) return;
      open.clear();
      list.replaceChildren(
        found.length
          ? rowList('hf-list', ...found.map(row))
          : h('p', { class: 'ez-faint', 'data-part': 'store-empty' }, t('models.store.none')),
      );
    } catch (e) {
      if (mine !== seq) return;
      list.replaceChildren(
        h('button', { class: 'ez-btn', type: 'button', 'data-part': 'store-retry', onclick: () => load() }, t('common.retry')),
      );
      msg.textContent = errText(e);
    } finally {
      if (mine === seq) el.removeAttribute('data-busy');
    }
  }

  return {
    el,
    /** The first time it shows it searches. @param {boolean} v */
    show(v) {
      el.hidden = !v;
      if (v && !loaded) load();
    },
    /** Something was downloaded, or got further. */
    repaint() {
      for (const paint of open.values()) paint();
    },
  };
}
