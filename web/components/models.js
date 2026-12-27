// Route /models: the local models on this machine, and the store to get more.

import { copyButton } from '../core/copy.js';
import { confirmDialog } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { fmtBytes } from '../core/format.js';
import { readQuery, writeQuery } from '../core/hash-query.js';
import { emptyState, listRow, pageShell, primaryAction, rowList, rowSwitch } from '../core/page.js';
import { pillGroup } from '../core/pills.js';
import { keepFocus } from '../core/refocus.js';
import { field, openSheet, sheetFoot } from '../core/sheet.js';
import { h, icon, t } from '../core/ui.js';
import { hfStore } from './hf-store.js';
import { downloadText, imageModels } from './image-models.js';
import { modelStore } from './model-store.js';

/**
 * A byte count in words ('1.5 GB'); '–' when there is none.
 * @param {number | null | undefined} n
 * @returns {string}
 */
function formatBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '–';
  return fmtBytes(n);
}

/** @type {View} */
export function modelsView(_params, outlet, ctx) {
  const { client } = ctx;
  const pullOpen = primaryAction('models-pull-open', t('models.pullTitle'), () => openPull());
  let alive = true;

  // Ollama is not running: one button sets it up; the commands, the download and Retry are the way by hand
  const setupBtn = h('button', { class: 'ez-btn', 'data-variant': 'primary', type: 'button', 'data-part': 'ollama-setup' });
  const setupLog = h('pre', { 'data-part': 'ollama-setup-log', 'aria-live': 'polite', 'aria-label': t('models.setupLog'), hidden: true });
  const setupErr = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'ollama-setup-error' });
  /** @param {string} cmd a shell command the user can copy */
  const cmdRow = (cmd) => {
    const b = copyButton({ text: cmd, label: t('models.copy'), copied: t('models.copied'), variant: 'ghost', size: 'sm' });
    return h('div', { 'data-part': 'cmd-row' }, h('code', { 'data-part': 'models-down-cmd' }, cmd), b);
  };
  // Homebrew only for an Ollama that is not there yet: one installed with the Mac app has no brew service
  const installRow = cmdRow('brew install ollama');
  const brewStartRow = cmdRow('brew services start ollama');
  const serveRow = cmdRow('ollama serve');
  const download = h(
    'a',
    { class: 'ez-btn', href: 'https://ollama.com/download', target: '_blank', rel: 'noopener noreferrer' },
    t('models.manualDownloadLink'),
  );
  const manual = h(
    'div',
    { 'data-part': 'ollama-manual' },
    installRow,
    brewStartRow,
    serveRow,
    h(
      'div',
      { 'data-part': 'ollama-manual-actions' },
      download,
      h('button', { class: 'ez-btn', type: 'button', onclick: () => refresh() }, t('common.retry')),
    ),
  );
  const downBox = h(
    'section',
    { 'data-part': 'models-down', hidden: true },
    emptyState(t('models.ollamaDown'), { key: 'ollama', actions: [setupBtn, manual] }),
    setupErr,
    setupLog,
  );
  /** @type {OllamaStatusResult} */
  let status = { installed: false, brew: false, running: false, setting: false };
  let settingUp = false,
    starting = false; // the request to set up is on its way, the daemon does not say `setting` yet
  const paintSetup = () => {
    for (const node of [installRow, brewStartRow]) node.hidden = status.installed || !status.brew;
    serveRow.hidden = !status.installed;
    download.hidden = status.installed;
    setupBtn.hidden = !status.installed && !status.brew;
    setupBtn.disabled = settingUp;
    setupBtn.textContent = settingUp ? t('models.setupBusy') : t(status.installed ? 'models.setupStart' : 'models.setupInstall');
  };
  setupBtn.addEventListener('click', async () => {
    setupErr.textContent = '';
    setupLog.textContent = '';
    setupLog.hidden = false;
    settingUp = true;
    starting = true;
    paintSetup();
    try {
      await client.request('models.ollamaSetup');
      starting = false;
    } catch (e) {
      starting = false;
      settingUp = false;
      setupErr.textContent = t('models.setupFailed', { message: errText(e) });
      setupLog.hidden = true;
      paintSetup();
    }
  });
  const offSetup = client.on('models.setup', (e) => {
    if (!alive) return;
    if (e.line) {
      setupLog.textContent += `${e.line}\n`;
      setupLog.scrollTop = setupLog.scrollHeight;
    }
    if (!e.done) return;
    settingUp = false;
    if (e.error) setupErr.textContent = t('models.setupFailed', { message: e.error });
    paintSetup();
    refresh();
  });
  const actionErr = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'page-error' });
  let down = false;
  /** @param {boolean} v */
  const setDown = (v) => {
    down = v;
    layout();
  };
  /** What shows: the images, or the text models with one of the two places to get more. */
  const layout = () => {
    const text = kind === 'text';
    downBox.hidden = !text || !down;
    localSec.hidden = !text || down;
    pullOpen.hidden = !text || down;
    moreSec.hidden = !text || down;
    store.show(text && !down && from === 'ollama');
    hf.show(text && !down && from === 'hf');
    images.show(!text);
    syncPulls();
  };

  // local models
  const localBody = h('div', { 'data-part': 'models-local-body' }, h('p', { class: 'ez-faint' }, t('common.loading')));
  const localSec = h('section', { 'data-part': 'page-section', 'data-section': 'local' }, localBody);

  /**
   * @param {HTMLButtonElement} btn
   * @param {() => Promise<unknown>} fn
   */
  const act = async (btn, fn) => {
    btn.disabled = true;
    actionErr.textContent = '';
    try {
      await fn();
    } catch (e) {
      actionErr.textContent = errText(e);
    }
    btn.disabled = false;
    refresh();
  };

  /**
   * @param {LocalModel[]} models what is on disk
   * @param {LocalModel[]} ps what is in memory
   */
  const renderLocal = (models, ps) => {
    const mem = new Map(ps.map((m) => [m.name, m.size]));
    if (!models.length) {
      localBody.replaceChildren(emptyState(t('models.none'), { key: 'models' }));
      return;
    }
    keepFocus(localBody, 'data-model', () => drawLocal(models, mem));
  };
  /**
   * @param {LocalModel[]} models
   * @param {Map<string, number>} mem model name -> bytes in memory
   */
  const drawLocal = (models, mem) => {
    localBody.replaceChildren(
      h(
        'div',
        { 'data-part': 'models-table-wrap' },
        h(
          'table',
          { class: 'ez-table', 'data-part': 'models-table' },
          h(
            'thead',
            {},
            h(
              'tr',
              {},
              ['name', 'size', 'params', 'quant', 'status', ''].map((k) => h('th', {}, k ? t(`models.col.${k}`) : '')),
            ),
          ),
          h(
            'tbody',
            {},
            models.map((m) => {
              const loaded = m.loaded || mem.has(m.name);
              const unload = h(
                'button',
                {
                  class: 'ez-btn',
                  'data-variant': 'ghost',
                  type: 'button',
                  'data-part': 'model-unload',
                  onclick: () => act(unload, () => client.request('models.unload', { name: m.name })),
                },
                t('models.unload'),
              );
              const del = h(
                'button',
                {
                  class: 'ez-btn',
                  'data-variant': 'ghost',
                  'data-size': 'icon',
                  type: 'button',
                  'data-part': 'model-delete',
                  title: t('models.delete'),
                  'aria-label': `${t('models.delete')}: ${m.name}`,
                  onclick: async () => {
                    if (
                      await confirmDialog({
                        title: t('models.deleteTitle'),
                        message: t('models.confirmDelete', { name: m.name }),
                        confirmLabel: t('models.delete'),
                        danger: true,
                      })
                    )
                      act(del, () => client.request('models.delete', { name: m.name }));
                  },
                },
                icon('trash'),
              );
              return h(
                'tr',
                { 'data-part': 'local-model-row', 'data-model': m.name, 'data-loaded': String(!!loaded) },
                h('td', { 'data-label': t('models.col.name') }, h('strong', {}, m.name)),
                h('td', { 'data-label': t('models.col.size') }, formatBytes(m.size)),
                h('td', { 'data-label': t('models.col.params') }, m.parameterSize ?? '–'),
                h('td', { 'data-label': t('models.col.quant') }, m.quantization ?? '–'),
                h(
                  'td',
                  { 'data-label': t('models.col.status') },
                  loaded
                    ? h(
                        'span',
                        { class: 'ez-badge', 'data-tone': 'success', 'data-part': 'model-loaded' },
                        mem.get(m.name) ? t('models.loadedSize', { size: formatBytes(mem.get(m.name)) }) : t('models.loaded'),
                      )
                    : h('span', { class: 'ez-faint' }, t('models.onDisk')),
                ),
                h('td', {}, h('div', { 'data-part': 'row-actions' }, loaded ? unload : null, del)),
              );
            }),
          ),
        ),
      ),
    );
  };

  // downloads: started in the sheet, followed here
  const progBox = h('div', { 'data-part': 'pull-list' });
  const pullsSec = h(
    'section',
    { 'data-part': 'page-section', 'data-section': 'pulls', hidden: true },
    h('div', { 'data-part': 'section-head' }, h('h2', {}, t('models.downloads'))),
    progBox,
  );
  /** @typedef {{ el: HTMLDivElement, bar: HTMLProgressElement, status: HTMLSpanElement, dismiss: HTMLButtonElement }} PullRow */
  /** @type {Map<string, PullRow>} one row per download, by model name */
  const rows = new Map();
  const syncPulls = () => {
    pullsSec.hidden = kind !== 'text' || down || !rows.size;
  };
  /** @param {string} name */
  const dropRow = (name) => {
    rows.get(name)?.el.remove();
    rows.delete(name);
    syncPulls();
  };
  /**
   * @param {string} name
   * @returns {PullRow}
   */
  function ensureRow(name) {
    let r = rows.get(name);
    if (r) return r;
    const bar = h('progress', { max: '100', value: '0', 'data-part': 'pull-bar', 'aria-label': `${t('models.downloads')}: ${name}` });
    const status = h('span', { class: 'ez-faint', 'data-part': 'pull-status' }, '…');
    const dismiss = h(
      'button',
      {
        class: 'ez-btn',
        'data-variant': 'ghost',
        'data-size': 'icon',
        type: 'button',
        'data-part': 'pull-dismiss',
        hidden: true,
        title: t('common.close'),
        'aria-label': `${t('common.close')}: ${name}`,
        onclick: () => dropRow(name),
      },
      icon('x'),
    );
    const el = h(
      'div',
      { 'data-part': 'pull-item', 'data-model': name },
      h('div', { 'data-part': 'pull-item-head' }, h('strong', {}, name), status, dismiss),
      bar,
    );
    progBox.prepend(el);
    r = { el, bar, status, dismiss };
    rows.set(name, r);
    syncPulls();
    return r;
  }
  /** @param {ClientEvents['models.pull']} e */
  const onPull = (e) => {
    if (!alive) return;
    store.progress(e);
    if (e.done) pulling.delete(e.name.toLowerCase());
    else pulling.set(e.name.toLowerCase(), e.total ? `${Math.floor(((e.completed ?? 0) / e.total) * 100)}%` : '…');
    hf.repaint();
    // a download that starts again does not continue in the row of the one that ended
    if (!e.done && rows.get(e.name)?.el.dataset.state) dropRow(e.name);
    const r = ensureRow(e.name);
    if (e.total) {
      r.bar.max = e.total;
      r.bar.value = e.completed ?? 0;
      r.status.textContent = `${e.status} ${Math.round(((e.completed ?? 0) / e.total) * 100)}%`;
    } else r.status.textContent = e.status ?? null;
    if (e.done) {
      r.el.dataset.state = e.error ? 'error' : 'done';
      r.dismiss.hidden = false;
      if (e.error) {
        r.status.className = 'ez-error';
        r.status.textContent = e.error;
      } else {
        r.bar.max = 1;
        r.bar.value = 1;
        r.status.textContent = t('models.pullDone');
        setTimeout(() => {
          if (alive && rows.get(e.name) === r) dropRow(e.name);
        }, 6000);
      }
      refresh();
    }
  };
  const off = client.on('models.pull', onPull);

  /** @param {string} name */
  const startPull = async (name) => {
    try {
      await client.request('models.pull', { name });
    } catch (e) {
      throw /** @type {RequestError} */ (e)?.code === 'conflict' ? new Error(t('models.alreadyPulling', { name })) : e;
    }
    if (rows.get(name)?.el.dataset.state) dropRow(name);
    ensureRow(name);
  };
  const store = modelStore({ client, pull: startPull });

  /** @type {Map<string, string>} name -> how far its download is */
  const pulling = new Map();
  /** @type {Set<string>} */
  let onDisk = new Set();
  const hf = hfStore({
    client,
    kind: 'text',
    get: (_repo, build) => startPull(build.install),
    state: (_repo, build) => {
      const name = build.install.toLowerCase();
      const full = name.includes(':') ? name : `${name}:latest`;
      return pulling.get(name) ?? (onDisk.has(full) ? t('models.store.installed') : null);
    },
  });
  /** @type {'text' | 'images'} */
  let kind = readQuery().get('kind') === 'images' ? 'images' : 'text';
  /** @type {'ollama' | 'hf'} */
  let from = readQuery().get('from') === 'hf' ? 'hf' : 'ollama';
  const kinds = pillGroup({
    part: 'models-kind',
    label: t('models.kind'),
    options: /** @type {const} */ (['text', 'images']).map((value) => ({ value, label: t(`models.kinds.${value}`) })),
    value: kind,
    onPick: (v) => {
      kind = v;
      writeQuery({ kind: v === 'text' ? null : v });
      layout();
    },
  });
  const moreSec = h(
    'section',
    { 'data-part': 'page-section', 'data-section': 'more' },
    pillGroup({
      part: 'models-from',
      label: t('models.source'),
      options: /** @type {const} */ (['ollama', 'hf']).map((value) => ({ value, label: t(`models.sources.${value}`) })),
      value: from,
      onPick: (v) => {
        from = v;
        writeQuery({ from: v === 'ollama' ? null : v });
        layout();
      },
    }),
    store.el,
    hf.el,
  );
  const images = imagesPart();

  function imagesPart() {
    /** @type {ImageStatus | null} */
    let status = null;
    const models = imageModels({ client });
    const hub = hfStore({
      client,
      kind: 'image',
      get: async (repo, build) => {
        await client.request('images.add', { repo, file: build.install });
      },
      state: (repo, build) => {
        const own = status?.models.find((m) => m.main === `${repo}/${build.install}`);
        if (!status || !own) return null;
        return downloadText(status, own.id) ?? (own.installed ? t('models.store.installed') : null);
      },
    });
    const forClaude = h('div');
    const el = h(
      'div',
      { 'data-part': 'models-images', hidden: true },
      h('section', { 'data-part': 'page-section', 'data-section': 'image-models' }, models.el, forClaude),
      h(
        'section',
        { 'data-part': 'page-section', 'data-section': 'image-variants' },
        h('div', { 'data-part': 'section-head' }, h('h2', {}, t('images.variants'))),
        hub.el,
      ),
    );
    /** @param {ImageStatus} s */
    const update = (s) => {
      if (!alive) return;
      const switched = status?.sessions !== s.sessions;
      status = s;
      models.update(s);
      hub.repaint();
      if (!switched) return;
      forClaude.replaceChildren(
        rowList(
          'images-claude',
          listRow({
            part: 'images-sessions',
            tag: 'div',
            lead: rowSwitch({
              part: 'images-sessions-switch',
              label: t('images.sessions'),
              checked: s.sessions,
              toggle: (on) => client.request('images.set', { sessions: on }),
              fail: (e) => {
                actionErr.textContent = errText(e);
              },
            }),
            title: h('strong', {}, t('images.sessions')),
          }),
        ),
      );
    };
    const load = async () => {
      try {
        update(await client.request('images.status'));
      } catch (e) {
        actionErr.textContent = errText(e);
      }
    };
    const offs = [client.on('images.updated', (e) => update(e.status)), client.on('reconnected', () => !el.hidden && load())];
    return {
      el,
      /** @param {boolean} v */
      show(v) {
        el.hidden = !v;
        hub.show(v);
        if (v && !status) load();
      },
      off: () => {
        for (const off of offs) off();
      },
    };
  }

  function openPull() {
    const picks = store.picks();
    const nameInput = h('input', {
      class: 'ez-input',
      id: 'pull-name',
      placeholder: picks[0] ?? '',
      autocomplete: 'off',
      spellcheck: 'false',
      required: true,
      'data-part': 'pull-name',
    });
    const pullErr = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'sheet-msg' });
    const submit = h(
      'button',
      { class: 'ez-btn', 'data-variant': 'primary', type: 'submit', 'data-part': 'pull-submit' },
      t('models.pull'),
    );
    const sheet = openSheet({
      title: t('models.pullTitle'),
      part: 'model-pull',
      formPart: 'pull-form',
      body: [
        field(t('models.pullName'), nameInput),
        picks.length
          ? h(
              'div',
              { 'data-part': 'pull-suggestions' },
              h('span', { 'data-part': 'field-hint' }, t('models.suggestions')),
              h(
                'div',
                { 'data-part': 'pull-chips' },
                picks.map((s) =>
                  h(
                    'button',
                    {
                      class: 'ez-pill',
                      type: 'button',
                      'data-part': 'pull-suggestion',
                      onclick: () => {
                        nameInput.value = s;
                        nameInput.focus();
                      },
                    },
                    s,
                  ),
                ),
              ),
            )
          : null,
        pullErr,
      ],
      foot: sheetFoot({ cancelPart: 'pull-cancel', save: submit, onCancel: () => sheet.close() }),
      onSubmit: async () => {
        const name = nameInput.value.trim();
        if (!name) return nameInput.focus();
        pullErr.textContent = '';
        submit.disabled = true;
        try {
          await startPull(name);
          sheet.close();
        } catch (e) {
          submit.disabled = false;
          pullErr.textContent = errText(e);
        }
      },
    });
  }

  let refreshes = 0,
    shown = '';
  async function refresh() {
    if (!alive) return;
    const mine = ++refreshes;
    // the timer, an event and a button can ask at once; only the last answer counts
    const stale = () => !alive || mine !== refreshes;
    try {
      const [list, ps] = await Promise.all([client.request('models.list'), client.request('models.ps')]);
      if (stale()) return;
      setDown(false);
      // the same answer every five seconds leaves the table, and a busy button in it, alone
      const next = JSON.stringify([list, ps]);
      if (next === shown) return;
      shown = next;
      renderLocal(list, ps);
      store.setInstalled(list);
      onDisk = new Set(list.map((m) => m.name.toLowerCase()));
      hf.repaint();
    } catch (e) {
      if (stale()) return;
      shown = '';
      if (/** @type {RequestError} */ (e)?.code === 'unavailable') {
        setDown(true);
        try {
          const next = await client.request('models.ollamaStatus');
          if (stale()) return;
          status = next;
          settingUp = next.setting || starting; // a setup started before this page loaded, or one whose end was missed
        } catch {}
        paintSetup();
      } else {
        setDown(false);
        localBody.replaceChildren(h('p', { class: 'ez-error', role: 'alert' }, errText(e)));
      }
    }
  }
  const timer = setInterval(() => {
    if (!document.hidden) refresh();
  }, 5000);
  const offRe = client.on('reconnected', () => refresh());
  setDown(false);
  refresh();

  const page = pageShell(ctx, { key: 'models', title: t('nav.models'), actions: [pullOpen] });
  page.append(kinds, actionErr, downBox, pullsSec, localSec, moreSec, images.el);
  outlet.append(page);
  return () => {
    alive = false;
    clearInterval(timer);
    off?.();
    offRe?.();
    offSetup?.();
    images.off();
  };
}
