import { errText } from '../core/errors.js';
import { fmtBytes, fmtNumber } from '../core/format.js';
import { h, profileColorVar, t } from '../core/ui.js';

const RANGES = ['today', '7d', '30d'];
const GROUPS = ['profile', 'model', 'day'];
const RELOAD_DELAY = 400;
/** @param {number} n */
const fmt = (n) => fmtNumber(n);

/**
 * Start of a range ('today', '7d', '30d') as an ISO time: local midnight of its first day.
 * @param {string} range
 * @param {Date} [now]
 * @returns {string}
 */
function rangeFrom(range, now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (range === '7d') d.setDate(d.getDate() - 6);
  else if (range === '30d') d.setDate(d.getDate() - 29);
  return d.toISOString();
}

/**
 * Tokens per account, model or day.
 * @param {ViewContext} ctx
 */
function tokensSection(ctx) {
  const { client, state } = ctx;
  let alive = true;
  let range = '7d',
    group = 'profile',
    seq = 0;

  /**
   * @param {string} part
   * @param {string[]} items
   * @param {string} key
   * @param {() => string} get
   * @param {(v: string) => void} set
   */
  const pillGroup = (part, items, key, get, set) => {
    const el = h(
      'div',
      { 'data-part': part, role: 'group', 'aria-label': t(`usage.${part}`) },
      items.map((v) =>
        h(
          'button',
          {
            class: 'ez-pill',
            type: 'button',
            'data-value': v,
            'data-active': String(get() === v),
            'aria-pressed': String(get() === v),
            onclick: () => {
              set(v);
              sync();
              load();
            },
          },
          t(`usage.${key}.${v}`),
        ),
      ),
    );
    const sync = () =>
      el.querySelectorAll('button').forEach((b) => {
        const on = String(b.dataset.value === get());
        b.dataset.active = on;
        b.setAttribute('aria-pressed', on);
      });
    return el;
  };
  const rangeSel = pillGroup(
    'usage-range',
    RANGES,
    'range',
    () => range,
    (v) => {
      range = v;
    },
  );
  const groupSel = pillGroup(
    'usage-group',
    GROUPS,
    'group',
    () => group,
    (v) => {
      group = v;
    },
  );

  const body = h('div', { 'data-part': 'usage-body' }, h('p', { class: 'ez-faint' }, t('common.loading')));
  const note = h('p', { class: 'ez-faint', 'data-part': 'usage-note' }, t('usage.note'));

  /** @param {string} key */
  const labelFor = (key) => {
    if (group === 'profile') return (state.get().profiles ?? []).find((p) => p.id === key)?.label ?? key;
    return key || '–';
  };
  /** @param {string} key */
  const colorFor = (key) => {
    if (group !== 'profile') return 'var(--ez-accent)';
    const p = (state.get().profiles ?? []).find((x) => x.id === key);
    return p ? profileColorVar(p.color) : 'var(--ez-accent)';
  };

  /** @param {UsageRow[]} rows */
  const render = (rows) => {
    if (!rows.length) {
      body.replaceChildren(h('p', { class: 'ez-empty', 'data-part': 'usage-empty' }, t('usage.empty')));
      return;
    }
    /** @param {UsageRow} r */
    const total = (r) => r.inputTokens + r.outputTokens;
    const max = Math.max(...rows.map(total), 1);
    const sum = rows.reduce(
      (a, r) => ({
        inputTokens: a.inputTokens + r.inputTokens,
        outputTokens: a.outputTokens + r.outputTokens,
        cacheReadTokens: a.cacheReadTokens + r.cacheReadTokens,
        cacheWriteTokens: a.cacheWriteTokens + r.cacheWriteTokens,
        turns: a.turns + r.turns,
      }),
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 0 },
    );

    const chart = h(
      'div',
      { 'data-part': 'usage-chart', role: 'img', 'aria-label': t('usage.chart') },
      rows.map((r) =>
        h(
          'div',
          { 'data-part': 'usage-bar-row', 'data-key': r.key },
          h('span', { 'data-part': 'usage-bar-label', title: labelFor(r.key) }, labelFor(r.key)),
          h(
            'span',
            { 'data-part': 'usage-bar-track' },
            h('span', { 'data-part': 'usage-bar', style: { width: `${(total(r) / max) * 100}%`, background: colorFor(r.key) } }),
          ),
          h('span', { 'data-part': 'usage-bar-value' }, fmt(total(r))),
        ),
      ),
    );

    const cols = ['key', 'input', 'output', 'cacheRead', 'cacheWrite', 'turns'];
    const table = h(
      'div',
      { 'data-part': 'usage-table-wrap' },
      h(
        'table',
        { class: 'ez-table', 'data-part': 'usage-table' },
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            cols.map((c, i) => h('th', { 'data-num': i ? '' : null }, c === 'key' ? t(`usage.group.${group}`) : t(`usage.col.${c}`))),
          ),
        ),
        h(
          'tbody',
          {},
          rows.map((r) =>
            h(
              'tr',
              { 'data-part': 'usage-row', 'data-key': r.key },
              h(
                'td',
                {},
                group === 'profile' ? h('span', { class: 'ez-dot', style: { background: colorFor(r.key) } }) : null,
                ' ',
                labelFor(r.key),
              ),
              h('td', { 'data-num': '' }, fmt(r.inputTokens)),
              h('td', { 'data-num': '' }, fmt(r.outputTokens)),
              h('td', { 'data-num': '' }, fmt(r.cacheReadTokens)),
              h('td', { 'data-num': '' }, fmt(r.cacheWriteTokens)),
              h('td', { 'data-num': '' }, fmt(r.turns)),
            ),
          ),
        ),
        h(
          'tfoot',
          {},
          h(
            'tr',
            { 'data-part': 'usage-total' },
            h('th', {}, t('usage.total')),
            h('th', { 'data-num': '' }, fmt(sum.inputTokens)),
            h('th', { 'data-num': '' }, fmt(sum.outputTokens)),
            h('th', { 'data-num': '' }, fmt(sum.cacheReadTokens)),
            h('th', { 'data-num': '' }, fmt(sum.cacheWriteTokens)),
            h('th', { 'data-num': '' }, fmt(sum.turns)),
          ),
        ),
      ),
    );
    body.replaceChildren(chart, table);
  };

  async function load() {
    const my = ++seq;
    try {
      // days are cut at this browser's midnight: minutes east of UTC
      const tz = group === 'day' ? { tzOffset: -new Date().getTimezoneOffset() } : {};
      const rows = await client.request('usage.summary', { from: rangeFrom(range), groupBy: group, ...tz });
      if (alive && my === seq) render(rows);
    } catch (e) {
      if (alive && my === seq) body.replaceChildren(h('p', { class: 'ez-error', role: 'alert' }, errText(e)));
    }
  }
  // every turn of every session reports usage, and the state changes more often still: one reload for a burst
  let waiting = 0;
  const soon = () => {
    clearTimeout(waiting);
    waiting = setTimeout(() => {
      if (alive) load();
    }, RELOAD_DELAY);
  };
  const unsub = state.subscribe(soon);
  const offRe = client.on('reconnected', () => load());
  const offUsage = client.on('session.usage', soon);
  load();

  const node = h(
    'section',
    { 'data-part': 'page-section', 'data-section': 'tokens' },
    h(
      'div',
      { 'data-part': 'usage-view' },
      h(
        'div',
        { 'data-part': 'section-head' },
        h('h2', {}, t('usage.tokens')),
        h('div', { 'data-part': 'usage-controls' }, rangeSel, groupSel),
      ),
      h('div', { 'data-part': 'usage-card' }, body),
      note,
    ),
  );
  return {
    node,
    dispose: () => {
      alive = false;
      clearTimeout(waiting);
      unsub?.();
      offRe?.();
      offUsage?.();
    },
  };
}

const HISTORY = 60,
  EVERY = 2000;

/**
 * This machine right now: processor, memory and the local models held in memory.
 * @param {ViewContext} ctx
 */
function systemSection(ctx) {
  const { client } = ctx;
  let alive = true,
    timer = 0,
    busy = false;
  /** @type {number[]} */
  const cpuLog = [];
  /** @type {number[]} */
  const memLog = [];

  /** @param {string} part */
  const spark = (part) =>
    h(
      'div',
      { 'data-part': 'sys-spark', 'data-spark': part, 'aria-hidden': 'true' },
      Array.from({ length: HISTORY }, () => h('i', {})),
    );
  /**
   * @param {HTMLElement} el
   * @param {number[]} log
   */
  const paintSpark = (el, log) => {
    const off = HISTORY - log.length;
    [...el.children].forEach((b, n) => {
      if (!(b instanceof HTMLElement)) return;
      const v = (n < off ? 0 : log[n - off]) ?? 0;
      b.style.transform = `scaleY(${Math.max(0.02, v).toFixed(3)})`;
      b.dataset.level = v > 0.9 ? 'high' : v > 0.7 ? 'mid' : 'low';
    });
  };
  /**
   * @param {string} key
   * @param {HTMLElement} sparkEl
   */
  const tile = (key, sparkEl) => {
    const value = h('b', { 'data-part': 'sys-value' }, '–');
    const sub = h('span', { 'data-part': 'sys-sub' }, '');
    const node = h(
      'div',
      { 'data-part': 'sys-tile', 'data-tile': key },
      h('span', { 'data-part': 'sys-label' }, t(`usage.sys.${key}`)),
      value,
      sparkEl,
      sub,
    );
    return { node, value, sub };
  };
  const cpuSpark = spark('cpu'),
    memSpark = spark('mem');
  const cpu = tile('cpu', cpuSpark),
    mem = tile('mem', memSpark);
  const host = h('p', { 'data-part': 'sys-host' });
  const loaded = h('div', { 'data-part': 'sys-models' });
  const err = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'sys-error' });
  const tiles = h('div', { 'data-part': 'sys-tiles' }, cpu.node, mem.node);

  /** @param {LocalModel[] | null} list the models in memory; null when Ollama does not answer */
  const paintModels = (list) => {
    if (list === null) {
      loaded.replaceChildren();
      return;
    }
    loaded.replaceChildren(
      h('span', { 'data-part': 'sys-label' }, t('usage.sys.models')),
      list.length
        ? h(
            'ul',
            { 'data-part': 'sys-model-list' },
            list.map((m) => h('li', { 'data-part': 'sys-model' }, h('code', {}, m.name), h('span', {}, fmtBytes(m.size)))),
          )
        : h('p', { 'data-part': 'sys-none' }, t('usage.sys.noModels')),
    );
  };
  async function read() {
    if (busy || document.hidden) return;
    busy = true;
    try {
      const [s, ps] = await Promise.all([client.request('system.stats'), client.request('models.ps').catch(() => null)]);
      if (!alive) return;
      err.textContent = '';
      cpuLog.push(s.cpu);
      memLog.push(s.memUsed / s.memTotal);
      if (cpuLog.length > HISTORY) {
        cpuLog.shift();
        memLog.shift();
      }
      cpu.value.textContent = `${Math.round(s.cpu * 100)}%`;
      cpu.sub.textContent = t('usage.sys.cpuSub', { cores: s.cores, load: fmtNumber(s.load, { maximumFractionDigits: 2 }) });
      mem.value.textContent = `${Math.round((s.memUsed / s.memTotal) * 100)}%`;
      mem.sub.textContent = t('usage.sys.memSub', {
        used: fmtBytes(s.memUsed),
        total: fmtBytes(s.memTotal),
        daemon: fmtBytes(s.daemonRss),
      });
      host.textContent = s.host;
      paintSpark(cpuSpark, cpuLog);
      paintSpark(memSpark, memLog);
      paintModels(ps);
    } catch (e) {
      if (!alive) return;
      err.textContent = errText(e);
    }
    busy = false;
  }
  read();
  timer = setInterval(read, EVERY);
  const onVis = () => {
    if (!document.hidden) read();
  };
  document.addEventListener('visibilitychange', onVis);

  const node = h(
    'section',
    { 'data-part': 'page-section', 'data-section': 'system' },
    h('div', { 'data-part': 'section-head' }, h('h2', {}, t('usage.sys.title')), host),
    tiles,
    loaded,
    err,
  );
  return {
    node,
    dispose: () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    },
  };
}

/**
 * Route /usage: what this computer is doing now, and the tokens that went through each account.
 * @type {View}
 */
export function usageView(_params, outlet, ctx) {
  ctx.setHeader(t('nav.usage'));
  const system = systemSection(ctx),
    tokens = tokensSection(ctx);
  outlet.append(h('div', { 'data-part': 'page', 'data-page': 'usage' }, system.node, tokens.node));
  return () => {
    system.dispose();
    tokens.dispose();
  };
}
