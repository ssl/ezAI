// Route /models: the local models on this machine.

import { copyButton } from '../core/copy.js';
import { confirmDialog } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { fmtBytes } from '../core/format.js';
import { keepFocus } from '../core/refocus.js';
import { field, openSheet, spacer } from '../core/sheet.js';
import { emptyState, h, icon, t } from '../core/ui.js';

const SUGGESTIONS = ['gemma4:e4b', 'qwen3.8:27b', 'qwen3-coder-next', 'gpt-oss:120b'];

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
  const pullOpen = h(
    'button',
    { class: 'ez-btn', 'data-variant': 'primary', type: 'button', 'data-part': 'models-pull-open', onclick: () => openPull() },
    icon('plus'),
    t('models.pullTitle'),
  );
  ctx.setHeader(t('nav.models'), pullOpen);
  let alive = true;

  // Ollama is not running: one button sets it up, the manual route sits below
  const setupBtn = h('button', { class: 'ez-btn', 'data-variant': 'primary', type: 'button', 'data-part': 'ollama-setup' });
  const setupLog = h('pre', { 'data-part': 'ollama-setup-log', 'aria-live': 'polite', 'aria-label': t('models.setupLog'), hidden: true });
  const setupErr = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'ollama-setup-error' });
  /** @param {string} cmd a shell command the user can copy */
  const cmdRow = (cmd) => {
    const b = copyButton({ text: cmd, label: t('models.copy'), copied: t('models.copied'), variant: 'ghost', size: 'sm' });
    return h('div', { 'data-part': 'cmd-row' }, h('code', { 'data-part': 'models-down-cmd' }, cmd), b);
  };
  // Homebrew only for an Ollama that is not there yet: one installed with the Mac app has no brew service
  const brewNote = h('p', { class: 'ez-muted' }, t('models.manualBrew'));
  const installRow = cmdRow('brew install ollama');
  const brewStartRow = cmdRow('brew services start ollama');
  const serveNote = h('p', { class: 'ez-muted' }, t('models.manualServe'));
  const serveRow = cmdRow('ollama serve');
  const downloadNote = h(
    'p',
    { class: 'ez-muted' },
    t('models.manualDownload'),
    ' ',
    h('a', { href: 'https://ollama.com/download', target: '_blank', rel: 'noopener noreferrer' }, t('models.manualDownloadLink')),
    '. ',
    t('models.manualOpen'),
  );
  const manual = h(
    'div',
    { 'data-part': 'ollama-manual' },
    brewNote,
    installRow,
    brewStartRow,
    serveNote,
    serveRow,
    downloadNote,
    h('div', {}, h('button', { class: 'ez-btn', type: 'button', onclick: () => refresh() }, t('common.retry'))),
  );
  const downBox = h(
    'section',
    { 'data-part': 'models-down', hidden: true },
    h('div', { 'data-part': 'section-head' }, h('h2', {}, t('models.ollamaDown'))),
    h('p', { class: 'ez-muted' }, t('models.ollamaHint')),
    h('div', {}, setupBtn),
    setupErr,
    setupLog,
    manual,
  );
  /** @type {OllamaStatusResult} */
  let status = { installed: false, brew: false, running: false, setting: false };
  let settingUp = false,
    starting = false; // the request to set up is on its way, the daemon does not say `setting` yet
  const paintSetup = () => {
    for (const node of [brewNote, installRow, brewStartRow]) node.hidden = status.installed || !status.brew;
    for (const node of [serveNote, serveRow]) node.hidden = !status.installed;
    downloadNote.hidden = status.installed;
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
    downBox.hidden = !v;
    localSec.hidden = v;
    pullOpen.hidden = v;
    syncPulls();
  };

  // local models
  const summary = h('p', { 'data-part': 'models-summary' });
  const localBody = h('div', { 'data-part': 'models-local-body' }, h('p', { class: 'ez-faint' }, t('common.loading')));
  const localSec = h(
    'section',
    { 'data-part': 'page-section', 'data-section': 'local' },
    h('div', { 'data-part': 'section-head' }, h('h2', {}, t('models.local')), summary),
    localBody,
  );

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
    summary.textContent = models.length
      ? t(models.length === 1 ? 'models.summaryOne' : 'models.summary', {
          n: models.length,
          size: formatBytes(models.reduce((a, m) => a + (m.size || 0), 0)),
        })
      : '';
    if (!models.length) {
      localBody.replaceChildren(emptyState(t('models.noneTitle'), t('models.none'), 'models'));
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
    pullsSec.hidden = down || !rows.size;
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

  function openPull() {
    const nameInput = h('input', {
      class: 'ez-input',
      id: 'pull-name',
      placeholder: SUGGESTIONS[0],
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
        h('p', { 'data-part': 'pull-hint' }, t('models.pullHint')),
        field(t('models.pullName'), nameInput),
        h(
          'div',
          { 'data-part': 'pull-suggestions' },
          h('span', { 'data-part': 'field-hint' }, t('models.suggestions')),
          h(
            'div',
            { 'data-part': 'pull-chips' },
            SUGGESTIONS.map((s) =>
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
        ),
        pullErr,
      ],
      foot: [spacer(), h('button', { class: 'ez-btn', type: 'button', onclick: () => sheet.close() }, t('common.cancel')), submit],
      onSubmit: async () => {
        const name = nameInput.value.trim();
        if (!name) return nameInput.focus();
        pullErr.textContent = '';
        submit.disabled = true;
        try {
          await client.request('models.pull', { name });
          if (rows.get(name)?.el.dataset.state) dropRow(name);
          ensureRow(name);
          sheet.close();
        } catch (e) {
          submit.disabled = false;
          pullErr.textContent = /** @type {RequestError} */ (e)?.code === 'conflict' ? t('models.alreadyPulling', { name }) : errText(e);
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

  outlet.append(h('div', { 'data-part': 'page', 'data-page': 'models' }, downBox, actionErr, pullsSec, localSec));
  return () => {
    alive = false;
    clearInterval(timer);
    off?.();
    offRe?.();
    offSetup?.();
  };
}
