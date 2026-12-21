// Route /settings: appearance, the folders ezAI may open, compacting, speech to text, starting at login, phone access, computer use, this installation, and the log of changes.

import { confirmDialog } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { fmtDateTime } from '../core/format.js';
import { pageError, pageShell } from '../core/page.js';
import { selectField } from '../core/select.js';
import { tokenStore } from '../core/store.js';
import { h, t } from '../core/ui.js';
import { computerUseSection } from './computer-use.js';
import { openFolderPicker } from './folder-picker.js';
import { phoneAccess } from './phone-access.js';
import { voiceSettings } from './voice-settings.js';

/** @type {Pick<ThemeMeta, 'id' | 'name'>[]} */
const FALLBACK_THEMES = [
  { id: 'default-dark', name: 'default-dark' },
  { id: 'default-light', name: 'default-light' },
];

/** @type {View} */
export function settingsView(_params, outlet, ctx) {
  const { client, state } = ctx;
  let alive = true;
  const s = () => state.get().settings;

  /**
   * @param {string} key
   * @param {HChild} lead
   * @param {...HChild} nodes
   */
  const section = (key, lead, ...nodes) =>
    h(
      'section',
      { 'data-part': 'page-section', 'data-section': key },
      h(
        'div',
        { 'data-part': 'section-head' },
        h('h2', { 'data-part': 'settings-heading' }, t(`settings.sections.${key}`)),
        lead ? h('p', {}, lead) : null,
      ),
      h('div', { 'data-part': 'settings-body' }, ...nodes),
    );
  /**
   * @param {string} label
   * @param {string} id
   * @param {HTMLElement} control
   * @param {string | null} [hint]
   */
  const row = (label, id, control, hint = null) =>
    h(
      'div',
      { 'data-part': 'settings-row' },
      h(
        'div',
        { 'data-part': 'settings-row-text' },
        h('label', { class: 'ez-label', for: id }, label),
        hint ? h('p', { 'data-part': 'field-hint' }, hint) : null,
      ),
      control,
    );

  // general
  const genErr = pageError();
  const genOk = h('p', { 'data-part': 'settings-saved', 'aria-live': 'polite' });
  /** @param {Partial<Settings>} patch */
  const save = async (patch) => {
    genErr.textContent = '';
    genOk.textContent = '';
    try {
      const next = await client.request('settings.update', patch);
      state.set({ settings: next });
      genOk.textContent = t('settings.saved');
    } catch (e) {
      genErr.textContent = errText(e);
    }
  };
  const langSel = selectField({
    id: 'set-lang',
    'data-part': 'settings-language',
    onchange: () => save({ language: /** @type {Settings['language']} */ (langSel.value) }),
    options: ['nl', 'en'].map((l) => ({ value: l, label: t(`settings.languages.${l}`) })),
    value: s().language,
  });
  const themeSel = selectField({ id: 'set-theme', 'data-part': 'settings-theme', onchange: () => save({ theme: themeSel.value }) });
  /** @param {Pick<ThemeMeta, 'id' | 'name'>[]} list */
  const fillThemes = (list) => {
    const cur = s().theme;
    const items = list.some((x) => x.id === cur) ? list : [...list, { id: cur, name: cur }];
    themeSel.setOptions(items.map((x) => ({ value: x.id, label: x.name ?? x.id })));
    themeSel.value = cur;
  };
  fillThemes(FALLBACK_THEMES);
  client
    .request('themes.list')
    .then((l) => {
      if (alive && Array.isArray(l) && l.length) fillThemes(l);
    })
    .catch(() => {});

  // compaction
  const compactOk = h('p', { 'data-part': 'settings-saved', 'aria-live': 'polite' });
  const compactErr = pageError();
  /** @param {Partial<Settings>} patch */
  const saveCompact = async (patch) => {
    compactErr.textContent = '';
    compactOk.textContent = '';
    try {
      const next = await client.request('settings.update', patch);
      state.set({ settings: next });
      compactOk.textContent = t('settings.saved');
      compactPct.disabled = !next.autoCompact;
    } catch (e) {
      compactErr.textContent = errText(e);
      autoCompact.checked = s().autoCompact;
      compactPct.value = String(s().autoCompactPercent);
    }
  };
  const autoCompact = h('input', {
    class: 'ez-switch',
    type: 'checkbox',
    role: 'switch',
    id: 'set-auto-compact',
    'data-part': 'settings-auto-compact',
    checked: s().autoCompact,
    onchange: () => saveCompact({ autoCompact: autoCompact.checked }),
  });
  const pcts = [60, 70, 80, 90];
  const compactPct = selectField({
    id: 'set-compact-percent',
    'data-part': 'settings-compact-percent',
    onchange: () => saveCompact({ autoCompactPercent: Number(compactPct.value) }),
    // a value set elsewhere (the protocol takes 50 to 95) stays selectable
    options: [...new Set([...pcts, s().autoCompactPercent])]
      .sort((a, b) => a - b)
      .map((n) => ({ value: String(n), label: t('settings.compaction.percentOption', { n }) })),
    value: String(s().autoCompactPercent),
  });
  compactPct.disabled = !s().autoCompact;

  // startup
  const startState = h('p', { 'data-part': 'startup-state', 'aria-live': 'polite' }, t('common.loading'));
  const startErr = pageError();
  /** @type {StartupStatus | null} what the switches showed last, for when a reload fails too */
  let lastStartup = null;
  /**
   * @param {string} id
   * @param {string} part
   * @param {(on: boolean) => { atLogin?: boolean, openDesktop?: boolean }} patch
   */
  const startSwitch = (id, part, patch) => {
    const input = h('input', {
      class: 'ez-switch',
      type: 'checkbox',
      role: 'switch',
      id,
      'data-part': part,
      disabled: true,
      onchange: async () => {
        startErr.textContent = '';
        atLogin.disabled = openDesktop.disabled = true;
        try {
          showStartup(await client.request('startup.set', patch(input.checked)));
        } catch (e) {
          startErr.textContent = errText(e);
          input.checked = !input.checked;
          await loadStartup();
        }
      },
    });
    return input;
  };
  const atLogin = startSwitch('set-start-login', 'startup-login', (on) => ({ atLogin: on }));
  const openDesktop = startSwitch('set-start-desktop', 'startup-desktop', (on) => ({ openDesktop: on }));
  /** @param {StartupStatus} st */
  const showStartup = (st) => {
    if (!alive) return;
    lastStartup = st;
    atLogin.checked = st.atLogin;
    openDesktop.checked = st.openDesktop;
    atLogin.disabled = !st.manager;
    openDesktop.disabled = !st.manager || !st.atLogin;
    startState.textContent = t(
      `settings.startup.${!st.manager ? 'unsupported' : st.service ? 'service' : st.atLogin ? 'installed' : 'off'}`,
    );
  };
  const loadStartup = () =>
    client
      .request('startup.get')
      .then(showStartup)
      .catch((/** @type {unknown} */ e) => {
        if (!alive) return;
        // the switches come back as they were, or a failed change after a failed reload would leave them off for good
        if (lastStartup) showStartup(lastStartup);
        startState.textContent = errText(e);
      });
  loadStartup();

  const phone = phoneAccess({ client, row });
  const voice = voiceSettings({ client, profiles: () => state.get().profiles, row });
  const computer = computerUseSection({ client, row });

  // folders: fileRoots, the first is where a new session starts
  const foldersList = h('ul', { 'data-part': 'folder-list' }, h('li', { class: 'ez-faint' }, t('common.loading')));
  const foldersErr = pageError();
  /** @type {FolderRoot[]} */
  let folders = [];
  /** @param {Promise<FolderRoot[]>} req */
  const applyFolders = async (req) => {
    foldersErr.textContent = '';
    try {
      showFolders(await req);
      return true;
    } catch (e) {
      if (alive) foldersErr.textContent = errText(e);
      return false;
    }
  };
  /** @param {string[]} roots */
  const setFolders = (roots) => applyFolders(client.request('folders.set', { roots }));
  /** @param {FolderRoot[]} list */
  const showFolders = (list) => {
    if (!alive) return;
    folders = list;
    const paths = list.map((f) => f.path);
    foldersList.replaceChildren(
      ...list.map((f, i) =>
        h(
          'li',
          { 'data-part': 'folder-row', 'data-path': f.path, 'data-missing': String(!f.exists) },
          h(
            'div',
            { 'data-part': 'folder-text' },
            h('span', { class: 'ez-mono', 'data-part': 'folder-path', title: f.abs }, f.path),
            i === 0 ? h('span', { 'data-part': 'folder-default' }, t('settings.folders.default')) : null,
            f.exists ? null : h('span', { class: 'ez-error', 'data-part': 'folder-missing' }, t('settings.folders.missing')),
          ),
          h(
            'div',
            { 'data-part': 'folder-actions' },
            f.exists
              ? null
              : h(
                  'button',
                  {
                    class: 'ez-btn',
                    type: 'button',
                    'data-part': 'folder-create',
                    onclick: () => applyFolders(client.request('folders.create', { path: f.path })),
                  },
                  t('settings.folders.create'),
                ),
            i === 0
              ? null
              : h(
                  'button',
                  {
                    class: 'ez-btn',
                    type: 'button',
                    'data-part': 'folder-make-default',
                    onclick: () => setFolders([f.path, ...paths.filter((p) => p !== f.path)]),
                  },
                  t('settings.folders.makeDefault'),
                ),
            h(
              'button',
              {
                class: 'ez-btn',
                type: 'button',
                'data-part': 'folder-remove',
                'aria-label': t('settings.folders.removeNamed', { path: f.path }),
                disabled: list.length < 2,
                title: list.length < 2 ? t('settings.folders.keepOne') : '',
                onclick: () => setFolders(paths.filter((p) => p !== f.path)),
              },
              t('settings.folders.remove'),
            ),
          ),
        ),
      ),
    );
  };
  const folderInput = h('input', {
    class: 'ez-input',
    id: 'set-folder-add',
    'data-part': 'folder-input',
    placeholder: t('settings.folders.placeholder'),
    spellcheck: 'false',
    autocomplete: 'off',
    maxlength: '4096',
  });
  const addFolder = async () => {
    const path = folderInput.value.trim();
    if (!path) return folderInput.focus();
    if (await setFolders([...folders.map((f) => f.path), path])) folderInput.value = '';
  };
  folderInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addFolder();
    }
  });
  const folderAdd = h(
    'button',
    { class: 'ez-btn', type: 'button', 'data-part': 'folder-add', onclick: addFolder },
    t('settings.folders.add'),
  );
  const folderBrowse = h(
    'button',
    {
      class: 'ez-btn',
      type: 'button',
      'data-part': 'folder-browse',
      'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
      onclick: (/** @type {MouseEvent} */ e) =>
        openFolderPicker(/** @type {HTMLElement} */ (e.currentTarget), {
          client,
          browse: true,
          label: t('settings.folders.browse'),
          value: folderInput.value.trim() || null,
          onPick: (path) => {
            folderInput.value = path;
            addFolder();
          },
        }),
    },
    t('settings.folders.browse'),
  );
  client
    .request('folders.get')
    .then(showFolders)
    .catch((/** @type {RequestError | null | undefined} */ e) => {
      if (!alive) return;
      folderInput.disabled = folderAdd.disabled = folderBrowse.disabled = true;
      foldersList.replaceChildren(
        h(
          'li',
          { class: e?.code === 'forbidden' ? 'ez-faint' : 'ez-error' },
          e?.code === 'forbidden' ? t('settings.folders.forbidden') : errText(e),
        ),
      );
    });

  // about
  const aboutVer = h('span', { 'data-part': 'about-version' }, '…');
  client
    .request('hello')
    .then((r) => {
      aboutVer.textContent = t('settings.versionLine', { version: r.version, protocol: r.protocol });
    })
    .catch(() => {
      aboutVer.textContent = '?';
    });
  const logout = h(
    'button',
    {
      class: 'ez-btn',
      'data-variant': 'danger',
      type: 'button',
      'data-part': 'logout',
      onclick: async () => {
        if (
          !(await confirmDialog({
            title: t('settings.logoutTitle'),
            message: t('settings.logoutText'),
            confirmLabel: t('settings.logout'),
            danger: true,
          }))
        )
          return;
        tokenStore.clear();
        location.reload();
      },
    },
    t('settings.logout'),
  );

  // change log
  const auditBox = h('div', { 'data-part': 'settings-audit' }, h('p', { class: 'ez-faint' }, t('common.loading')));
  client
    .request('audit.list', { limit: 100 })
    .then((rows) => {
      if (!alive) return;
      if (!rows.length) {
        auditBox.replaceChildren(h('p', { class: 'ez-faint' }, t('settings.auditEmpty')));
        return;
      }
      auditBox.replaceChildren(
        h(
          'div',
          { 'data-part': 'audit-scroll' },
          h(
            'table',
            { class: 'ez-table' },
            h(
              'thead',
              {},
              h(
                'tr',
                {},
                ['time', 'op', 'summary'].map((k) => h('th', {}, t(`settings.audit.${k}`))),
              ),
            ),
            h(
              'tbody',
              {},
              rows.map((r) =>
                h(
                  'tr',
                  {},
                  h(
                    'td',
                    { class: 'ez-mono' },
                    fmtDateTime(r.at, {
                      day: 'numeric',
                      month: 'short',
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    }),
                  ),
                  h('td', { class: 'ez-mono' }, r.op),
                  h('td', {}, r.summary),
                ),
              ),
            ),
          ),
        ),
      );
    })
    .catch((/** @type {RequestError | null | undefined} */ e) => {
      if (!alive) return;
      auditBox.replaceChildren(
        h(
          'p',
          { class: e?.code === 'forbidden' ? 'ez-faint' : 'ez-error' },
          e?.code === 'forbidden' ? t('settings.auditForbidden') : errText(e),
        ),
      );
    });

  const page = pageShell(ctx, { key: 'settings', title: t('nav.settings') });
  outlet.append(page);
  page.append(
    section('appearance', genOk, row(t('settings.language'), 'set-lang', langSel), row(t('settings.theme'), 'set-theme', themeSel), genErr),
    section(
      'folders',
      t('settings.folders.lead'),
      foldersList,
      h('div', { 'data-part': 'folder-add-row' }, folderInput, folderBrowse, folderAdd),
      foldersErr,
    ),
    section(
      'compaction',
      compactOk,
      row(t('settings.compaction.auto'), 'set-auto-compact', autoCompact, t('settings.compaction.autoHint')),
      row(t('settings.compaction.percent'), 'set-compact-percent', compactPct, t('settings.compaction.percentHint')),
      compactErr,
    ),
    section('voice', voice.state, ...voice.body),
    section(
      'startup',
      startState,
      row(t('settings.startup.atLogin'), 'set-start-login', atLogin),
      row(t('settings.startup.openDesktop'), 'set-start-desktop', openDesktop),
      startErr,
    ),
    section('phone', phone.state, ...phone.body),
    computer.el,
    section(
      'about',
      null,
      h(
        'div',
        { 'data-part': 'settings-row' },
        h('div', { 'data-part': 'settings-row-text' }, h('span', { class: 'ez-label' }, t('settings.version'))),
        aboutVer,
      ),
      h(
        'div',
        { 'data-part': 'settings-row' },
        h('div', { 'data-part': 'settings-row-text' }, h('span', { class: 'ez-label' }, t('settings.device'))),
        logout,
      ),
    ),
    section('audit', null, auditBox),
  );

  return () => {
    alive = false;
    phone.stop();
    voice.stop();
    computer.stop();
  };
}
