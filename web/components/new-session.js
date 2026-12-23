import { hasEffort, kindsFor, takesImages, usable, watchLimits } from '../core/accounts-data.js';
import { uploadAll } from '../core/attachments.js';
import { EFFORTS, MODES } from '../core/constants.js';
import { readMessageDraft, writeMessageDraft } from '../core/drafts.js';
import { errText } from '../core/errors.js';
import { loadLast, saveLast } from '../core/last-choices.js';
import { shortPath } from '../core/page.js';
import { expandPrompt, promptsFor, withPrompts } from '../core/prompts.js';
import { selectField } from '../core/select.js';
import { KINDS, pickKind, reasonText, startKind } from '../core/session-kind.js';
import { h, icon, navigate, t } from '../core/ui.js';
import { accountChip, paintAccountChip } from './account-chip.js';
import { openAccountMenu } from './account-menu.js';
import { openFolderPicker } from './folder-picker.js';
import { modelLabel, openModelPicker } from './model-picker.js';
import { attachInputExtras } from './session/input-extras.js';
import { createVoiceButton } from './session/voice-button.js';

/** @type {View} */
export function newSessionView(_params, outlet, ctx) {
  ctx.setHeader(''); // the page's own heading names it, as on every page outside a session
  const { client, store, state } = ctx;
  /** @type {SessionKind} what the session will be */
  let kind = 'code';
  /** @type {SessionKind} what the user chose; `kind` differs while the model cannot run it */
  let wanted = 'code';
  let busy = false;
  let modelsSeq = 0;
  /** @type {LastChoices} */
  let last = { models: {} };
  /** @type {(() => void) | null} */
  let unsub = null;

  let profileId = '';
  const profileBtn = accountChip('ns-profile', (a) => openAccounts(a));
  ctx.setAccount(profileBtn);
  const profileNote = h('p', { class: 'ez-faint', 'data-part': 'ns-profile-note' });
  /** @type {ModelOption[]} */
  let models = [];
  let modelValue = '';
  const modelSel = h('button', {
    type: 'button',
    class: 'ez-pill',
    'data-part': 'ns-model',
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
    onclick: (e) =>
      openModelPicker(e.currentTarget, {
        // a model that cannot run the current kind is marked, and picking it switches the kind
        models: models.map((m) => {
          const k = kindsFor(profile(), m)[kind];
          return k.ok ? m : { ...m, unavailable: reasonText(k.reason, profile(), m) };
        }),
        value: modelValue,
        onSelect: (id) => {
          setModel(id);
          remember({ profileId, model: id });
        },
      }),
  });
  /** @param {string} id */
  function setModel(id) {
    modelValue = id || '';
    modelSel.dataset.value = modelValue;
    modelSel.replaceChildren(h('span', {}, modelLabel(models, modelValue)), icon('chevronDown'));
    modelSel.setAttribute('aria-label', `${t('newSession.model')}: ${modelLabel(models, modelValue)}`);
    applyKind();
    paintProfile();
  }
  const modelOption = () => models.find((m) => m.id === modelValue) ?? null;

  const kindNote = h('p', { class: 'ez-faint', id: 'ns-kind-note', 'data-part': 'ns-kind-note', 'aria-live': 'polite' });
  const kindGroup = h(
    'div',
    { 'data-part': 'ns-kind', role: 'group', 'aria-label': t('newSession.kind'), 'aria-describedby': 'ns-kind-note' },
    KINDS.map((k) =>
      h(
        'button',
        {
          type: 'button',
          class: 'ez-pill',
          'data-part': 'ns-kind-option',
          'data-kind': k,
          'aria-pressed': 'false',
          onclick: () => {
            wanted = k;
            remember({ profileId, kind: k });
            applyKind();
          },
        },
        t(`newSession.kinds.${k}`),
      ),
    ),
  );
  const cwd = { value: '' };
  const cwdBtn = h('button', {
    type: 'button',
    class: 'ez-pill',
    'data-part': 'ns-cwd',
    'aria-haspopup': 'dialog',
    'aria-expanded': 'false',
    onclick: (e) =>
      openFolderPicker(e.currentTarget, {
        client,
        value: cwd.value,
        onPick: (p) => {
          cwd.value = p;
          paintCwd();
          loadCommands();
          remember({ cwd: p });
        },
      }),
  });
  function paintCwd() {
    cwdBtn.replaceChildren(...[icon('folder'), cwd.value ? h('span', {}, shortPath(cwd.value)) : null].filter((n) => n !== null));
    cwdBtn.dataset.value = cwd.value;
    cwdBtn.dataset.set = String(!!cwd.value);
    cwdBtn.title = cwd.value || t('newSession.cwd');
    cwdBtn.setAttribute('aria-label', `${t('newSession.cwd')}: ${cwd.value || t('newSession.cwdChip')}`);
  }
  paintCwd();
  const modeSel = selectField({
    variant: 'chip',
    'data-part': 'ns-mode',
    'aria-label': t('newSession.permissionMode'),
    value: 'ask',
    options: MODES.map((m) => ({ value: m, label: t(`newSession.mode.${m}`), short: t(`newSession.modeShort.${m}`) })),
  });
  const effortSel = selectField({
    variant: 'chip',
    'data-part': 'ns-effort',
    'aria-label': t('newSession.effort'),
    value: 'default',
    options: EFFORTS.map((e) => ({
      value: e,
      label: t(`newSession.efforts.${e}`),
      short: e === 'default' ? t('newSession.effortShort') : t(`newSession.efforts.${e}`),
    })),
  });
  /** @param {LastChoicesPatch} patch */
  const remember = (patch) => {
    const { model, kind: k, ...rest } = patch;
    Object.assign(last, rest);
    if (model && patch.profileId != null) last.models = { ...last.models, [patch.profileId]: model };
    if (k && patch.profileId != null) last.kinds = { ...last.kinds, [patch.profileId]: k };
    saveLast(store, patch);
  };
  /** Daybreak for this session: null follows the account until the pill is switched. @type {boolean | null} */
  let daybreakPick = null;
  let daybreakFor = '';
  /** A ChatGPT code session on a model that offers Daybreak (an unknown model counts as offering it). */
  const daybreakOffered = () => {
    if (kind !== 'code' || profile()?.type !== 'chatgpt') return false;
    const m = modelOption();
    return m ? !!m.daybreak : true;
  };
  const daybreakOn = () => daybreakPick ?? !!profile()?.daybreak;
  const daybreakBtn = h(
    'button',
    {
      type: 'button',
      class: 'ez-pill',
      'data-part': 'ns-daybreak',
      title: t('newSession.daybreakHint'),
      onclick: () => {
        daybreakPick = !daybreakOn();
        paintDaybreak();
      },
    },
    h('span', {}, t('newSession.daybreak')),
  );
  function paintDaybreak() {
    // another account starts again from its own default
    if (daybreakFor !== profileId) {
      daybreakFor = profileId;
      daybreakPick = null;
    }
    daybreakBtn.hidden = !daybreakOffered();
    daybreakBtn.setAttribute('aria-pressed', String(daybreakOn()));
  }
  modeSel.addEventListener('change', () => remember({ mode: /** @type {PermissionMode} */ (modeSel.value) }));
  effortSel.addEventListener('change', () => remember({ effort: /** @type {Effort} */ (effortSel.value) }));
  const prompt = h('textarea', {
    id: 'ns-prompt',
    'data-part': 'ns-prompt',
    rows: '2',
    placeholder: t('newSession.promptPlaceholder'),
    'aria-label': t('newSession.prompt'),
  });
  prompt.value = readMessageDraft('new');
  const err = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'ns-error' });
  /** A missing session folder links to Settings, where it can be created or another one added. @param {unknown} ex */
  const showError = (ex) => {
    const reason = /** @type {{ details?: { reason?: string } }} */ (ex)?.details?.reason;
    err.replaceChildren(errText(ex));
    if (reason === 'no_folder')
      err.append(' ', h('a', { href: '#/settings', 'data-part': 'ns-folders-link' }, t('newSession.openFolders')));
  };
  const submit = h(
    'button',
    {
      class: 'ez-btn',
      'data-variant': 'primary',
      'data-size': 'icon',
      type: 'submit',
      'data-part': 'ns-submit',
      'aria-label': t('newSession.start'),
    },
    icon('arrowUp'),
  );
  const attachBtn = h(
    'button',
    {
      type: 'button',
      class: 'ez-pill',
      'data-part': 'composer-attach',
      'aria-label': t('session.composer.attach'),
      title: t('session.composer.attach'),
      onclick: () => extras.pickFiles(),
    },
    icon('plus'),
  );
  const thumbs = h('div', { 'data-part': 'composer-images', hidden: true });
  const suggest = h('div', { 'data-part': 'suggest', role: 'listbox', 'aria-label': t('session.suggest.label'), hidden: true });
  const voice = createVoiceButton({ client, ta: prompt });
  /** @type {CommandInfo[]} */
  let custom = [];
  let customKey = '';
  const syncSubmit = () => {
    submit.disabled = busy || (!prompt.value.trim() && !extras.hasAttachments());
  };
  /** @type {ReturnType<typeof attachInputExtras>} */
  let extras;
  prompt.addEventListener('input', () => {
    writeMessageDraft('new', prompt.value);
    loadCommands();
    prompt.style.height = 'auto';
    prompt.style.height = `${Math.min(prompt.scrollHeight, 240)}px`;
    syncSubmit();
  });

  const profile = () => state.get().profiles.find((p) => p.id === profileId);
  async function loadCommands() {
    const key = `${profileId}|${cwd.value}`;
    if (key === customKey) return;
    customKey = key;
    if (kind !== 'code' || !cwd.value || profile()?.type !== 'claude') {
      customKey = '';
      custom = [];
      return;
    }
    try {
      const r = await client.request('sessions.commands', { cwd: cwd.value, profileId });
      if (key === customKey) custom = r.commands;
    } catch {
      custom = [];
    }
  }
  /** Settles `kind` from the choice, the account and the model, and shows what goes with it. */
  function applyKind() {
    const p = profile();
    const m = modelOption();
    const picked = pickKind(p, m, wanted);
    kind = picked.kind;
    const kinds = kindsFor(p, m);
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (kindGroup.querySelectorAll('[data-part="ns-kind-option"]'))) {
      const k = /** @type {SessionKind} */ (b.dataset.kind);
      b.setAttribute('aria-pressed', String(k === kind));
      b.dataset.active = String(k === kind);
      b.disabled = !kinds[k].ok;
      b.title = kinds[k].ok ? t(`newSession.kindHint.${k}`) : reasonText(kinds[k].reason, p, m);
    }
    kindNote.textContent = picked.note;
    cwdBtn.hidden = kind === 'chat';
    modeSel.hidden = kind === 'chat';
    effortSel.hidden = kind === 'chat' || !hasEffort(p);
    paintDaybreak();
    extras?.repaint();
    loadCommands();
    syncSubmit();
  }

  const limitsWatch = watchLimits(client, () => {
    if (outlet.isConnected) paintProfile();
  });
  function paintProfile() {
    const p = profile();
    paintAccountChip(profileBtn, p, p ? limitsWatch.limits.get(p.id) : undefined, {
      fallback: t('newSession.profile'),
      label: t('newSession.profile'),
      model: modelValue,
    });
  }
  /** @param {HTMLElement} anchor */
  function openAccounts(anchor) {
    openAccountMenu(anchor, {
      profiles: state.get().profiles,
      limits: limitsWatch.limits,
      value: profileId,
      label: t('newSession.profile'),
      onSelect: (id) => {
        setProfile(id);
        prompt.focus();
      },
    });
  }
  /** @param {string} id */
  function setProfile(id) {
    if (id === profileId) return;
    profileId = id;
    remember({ profileId: id });
    loadModels();
  }

  async function loadModels() {
    const p = profile();
    const seq = ++modelsSeq;
    modelSel.disabled = true;
    paintProfile();
    profileNote.textContent = p && !usable(p) ? t('newSession.noToken') : '';
    wanted = startKind(p, last.kinds?.[profileId]);
    models = [];
    setModel('');
    if (!p) return;
    /** @type {ModelOption[]} */
    let list = [];
    try {
      list = await client.request('profiles.models', { id: p.id });
    } catch {
      list = [];
    }
    if (seq !== modelsSeq) return;
    models = list;
    const want = last.models[p.id];
    const fits = models.find((m) => kindsFor(p, m)[wanted].ok);
    setModel(want && models.some((m) => m.id === want) ? want : ((fits ?? models[0])?.id ?? ''));
    modelSel.disabled = false;
  }

  /**
   * @param {boolean} initial
   * @param {boolean} [force]
   */
  function fillProfiles(initial, force = false) {
    const profiles = state.get().profiles;
    const prev = profileId;
    const pick = [prev, last.profileId, ...profiles.filter(usable).map((p) => p.id)].find(
      (id) => id && profiles.some((p) => p.id === id && usable(p)),
    );
    if (pick) profileId = pick;
    if (initial || force || profileId !== prev) loadModels();
    else paintProfile();
  }

  /** @param {Event} [e] */
  async function doSubmit(e) {
    e?.preventDefault();
    if (busy) return;
    err.textContent = '';
    const p = profile();
    if (!p || !usable(p)) {
      err.textContent = t('newSession.noToken');
      return;
    }
    const typed = prompt.value.trim();
    // a saved prompt's /name goes out as its text, so every engine gets it
    const text = expandPrompt(typed, promptsFor(state.get().prompts, p.id)) ?? typed;
    if (!text && !extras.hasAttachments()) {
      err.textContent = t('newSession.promptRequired');
      prompt.focus();
      return;
    }
    const permissionMode = /** @type {PermissionMode} */ (modeSel.value);
    const effort = /** @type {Effort} */ (effortSel.value);
    voice.cancel();
    busy = true;
    syncSubmit();
    const sent = extras.take();
    const images = extras.payload(sent.images);
    const dir = cwd.value.trim();
    try {
      const files = await uploadAll(client, extras.usable(sent.files));
      const s = await client.request('sessions.create', {
        kind,
        profileId: p.id,
        prompt: text,
        ...(images.length ? { images } : {}),
        ...(files.length ? { attachments: files.map((a) => String(a.id)) } : {}),
        ...(modelValue ? { model: modelValue } : {}),
        ...(kind === 'code' ? { permissionMode, ...(hasEffort(p) ? { effort } : {}), ...(dir ? { cwd: dir } : {}) } : {}),
        ...(daybreakOffered() && daybreakOn() !== !!p.daybreak ? { daybreak: daybreakOn() } : {}),
      });
      await saveLast(store, {
        profileId: p.id,
        kind: wanted,
        ...(modelValue ? { model: modelValue } : {}),
        ...(kind === 'code' ? { cwd: cwd.value.trim(), mode: permissionMode, effort } : {}),
      });
      extras.release(sent.images);
      writeMessageDraft('new', '');
      navigate(`/s/${encodeURIComponent(s.id)}`);
    } catch (ex) {
      showError(ex);
      extras.restore(sent);
      busy = false;
      syncSubmit();
    }
  }

  const box = h(
    'div',
    {
      'data-part': 'composer-box',
      onclick: (e) => {
        if (e.target === e.currentTarget) prompt.focus();
      },
    },
    thumbs,
    prompt,
    h(
      'div',
      { 'data-part': 'composer-row' },
      attachBtn,
      h('div', { 'data-part': 'composer-pills' }, modelSel, modeSel, effortSel, daybreakBtn),
      h('div', { 'data-part': 'composer-end' }, cwdBtn, voice.el, submit),
    ),
  );
  const form = h('form', { 'data-part': 'ns-form', onsubmit: doSubmit }, box, kindNote, profileNote, err);

  outlet.append(
    h(
      'div',
      { 'data-part': 'new-session' },
      h('div', { 'data-part': 'ns-stage' }, h('h1', {}, t('newSession.title')), kindGroup),
      h('div', { 'data-part': 'composer' }, suggest, form),
    ),
  );
  extras = attachInputExtras({
    ta: prompt,
    box,
    thumbs,
    suggest,
    takesImages: () => takesImages(profile(), modelOption(), kind),
    kind: () => kind,
    getCommands: () =>
      withPrompts(
        kind === 'code' && profile()?.type === 'claude'
          ? [
              { name: 'compact', description: t('session.cmd.compact') },
              { name: 'goal', description: t('session.cmd.goal') },
              ...custom.map((c) => ({ name: c.name, description: c.description || t(`session.cmd.${c.kind}`) })),
            ].sort((a, b) => a.name.localeCompare(b.name))
          : [],
        promptsFor(state.get().prompts, profileId),
      ),
    searchFiles: (q) =>
      kind === 'code' && cwd.value ? client.request('sessions.files', { cwd: cwd.value, q }).then((r) => r.files) : Promise.resolve([]),
    onChange: () => {
      prompt.style.height = 'auto';
      prompt.style.height = `${Math.min(prompt.scrollHeight, 240)}px`;
      syncSubmit();
    },
  });
  // after the extras, so a picked suggestion stops this listener
  prompt.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    if (!e.shiftKey || e.metaKey || e.ctrlKey) {
      e.preventDefault();
      doSubmit();
    }
  });
  syncSubmit();

  (async () => {
    last = await loadLast(store);
    if (!outlet.isConnected) return;
    if (typeof last.cwd === 'string') {
      cwd.value = last.cwd;
      paintCwd();
    }
    if (last.mode && MODES.includes(last.mode)) modeSel.value = last.mode;
    if (last.effort && EFFORTS.includes(last.effort)) effortSel.value = last.effort;
    fillProfiles(true);
    prompt.focus();
  })();

  const profilesKey = () =>
    state
      .get()
      .profiles.map((p) => `${p.id}:${p.label}:${usable(p)}:${JSON.stringify(p.kinds ?? null)}`)
      .join();
  let signature = profilesKey();
  unsub = state.subscribe(() => {
    if (!outlet.isConnected) return;
    paintDaybreak();
    const sig = profilesKey();
    if (sig !== signature) {
      signature = sig;
      fillProfiles(false);
    }
  });
  return () => {
    unsub?.();
    limitsWatch.dispose();
    modelsSeq++;
    ctx.clearAccount(profileBtn);
  };
}
