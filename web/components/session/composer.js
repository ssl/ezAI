import { hasEffort, takesImages } from '../../core/accounts-data.js';
import { pushPromptHistory, readMessageDraft, readPromptHistory, writeMessageDraft } from '../../core/drafts.js';
import { elapsed } from '../../core/format.js';
import { imageSrc } from '../../core/images.js';
import { h, icon, t } from '../../core/ui.js';
import { attachInputExtras } from './input-extras.js';
import { createVoiceButton } from './voice-button.js';

/** The Stop the send button turns into ignores a tap this soon after a send. */
const STOP_AFTER_SEND_MS = 1_000;

/**
 * @typedef {object} ComposerOptions
 * @property {(text: string, images: ImagePayload[], files: Attachment[]) => boolean | void | Promise<boolean | void>} onSend false puts the text, images and files back in the field
 * @property {() => void} onStop
 * @property {(anchor: HTMLButtonElement) => void} onModel
 * @property {(anchor: HTMLButtonElement) => void} onMode
 * @property {(anchor: HTMLButtonElement) => void} onEffort
 * @property {() => void} [onCycleMode] Shift+Tab
 * @property {() => import('./input-extras.js').SlashCommand[]} [getCommands]
 * @property {(q: string) => Promise<string[]>} [searchFiles]
 * @property {string} [draftKey] where unsent text is kept, so it is still there after switching tabs
 * @property {Client} client for the microphone's speech to text
 */
/**
 * @typedef {object} ComposerState
 * @property {Session} session
 * @property {Profile | null} [profile]
 * @property {ModelOption | null} [model] the option of the session's model, when the account lists it
 * @property {boolean} isRunning
 * @property {string | null} [modelText] label of the model
 */

/** Gives every composer's note its own id. */
let composers = 0;

/** @param {ComposerOptions} options */
export function createComposer({
  onSend,
  onStop,
  onModel,
  onMode,
  onEffort,
  onCycleMode,
  getCommands = () => [],
  searchFiles = async () => [],
  draftKey = '',
  client,
}) {
  const ta = h('textarea', {
    'data-part': 'composer-input',
    rows: '1',
    'aria-label': t('session.composer.label'),
    placeholder: t('session.composer.placeholderShort'),
    title: t('session.composer.placeholder'),
  });
  const sendBtn = h('button', {
    type: 'button',
    class: 'ez-btn',
    'data-variant': 'primary',
    'data-size': 'icon',
    'data-part': 'composer-send',
  });
  /**
   * @param {string} part
   * @param {'menu' | 'listbox'} popup what the pill opens
   * @param {(anchor: HTMLButtonElement) => void} onclick
   */
  const pillBtn = (part, popup, onclick) =>
    h('button', {
      type: 'button',
      class: 'ez-pill',
      'data-part': part,
      'aria-haspopup': popup,
      'aria-expanded': 'false',
      onclick: (e) => onclick(e.currentTarget),
    });
  const modelPill = pillBtn('model-pill', 'menu', (a) => onModel(a));
  const modePill = pillBtn('mode-pill', 'listbox', (a) => onMode(a));
  const effortPill = pillBtn('effort-pill', 'listbox', (a) => onEffort(a));
  // a ChatGPT turn keeps the mode it started with
  const modeNext = h('span', { 'data-part': 'mode-next', id: `mode-next-${++composers}`, hidden: true });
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
  const live = h('span', { 'data-part': 'composer-live', role: 'status', hidden: true });
  let liveSince = 0,
    liveTimer = 0;
  /** @type {'' | 'running' | 'waiting_approval'} */
  let liveState = '';
  const paintLive = () => {
    if (liveState === 'running')
      live.replaceChildren(
        h('span', { class: 'ez-spin' }),
        h(
          'span',
          { 'data-part': 'live-text' },
          `${t('sidebar.status.running')}, ${elapsed(Math.max(0, Math.round((Date.now() - liveSince) / 1000)))}`,
        ),
      );
    else if (liveState === 'waiting_approval')
      live.replaceChildren(icon('pauseCircle'), h('span', { 'data-part': 'live-text' }, t('session.composer.waiting')));
  };
  /** @param {typeof liveState} state */
  const setLive = (state) => {
    if (state === liveState) return;
    if (state === 'running' && liveState !== 'waiting_approval') liveSince = Date.now();
    liveState = state;
    live.dataset.state = state;
    live.hidden = !state;
    clearInterval(liveTimer);
    liveTimer = 0;
    if (state === 'running')
      liveTimer = setInterval(() => {
        if (!el.isConnected) {
          clearInterval(liveTimer);
          liveTimer = 0;
          return;
        }
        paintLive();
      }, 1000);
    paintLive();
  };
  const thumbs = h('div', { 'data-part': 'composer-images', hidden: true });
  const suggest = h('div', { 'data-part': 'suggest', role: 'listbox', 'aria-label': t('session.suggest.label'), hidden: true });
  const voice = createVoiceButton({ client, ta });
  const box = h(
    'div',
    {
      'data-part': 'composer-box',
      onclick: (e) => {
        if (e.target === e.currentTarget) ta.focus();
      },
    },
    thumbs,
    ta,
    h(
      'div',
      { 'data-part': 'composer-row' },
      attachBtn,
      h('div', { 'data-part': 'composer-pills' }, modelPill, modePill, modeNext, effortPill),
      live,
      voice.el,
      sendBtn,
    ),
  );
  const el = h('div', { 'data-part': 'composer' }, suggest, box);
  let running = false;
  let sentAt = 0;
  /** @type {Profile | null} */
  let account = null;
  /** @type {ModelOption | null} */
  let modelOption = null;
  /** @type {SessionKind} */
  let kind = 'code';
  const extras = attachInputExtras({
    ta,
    box,
    thumbs,
    suggest,
    getCommands,
    searchFiles,
    takesImages: () => takesImages(account, modelOption, kind),
    kind: () => kind,
    onChange: () => {
      autosize();
      refreshSend();
    },
  });

  const autosize = () => {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  };
  const refreshSend = () => {
    const stop = running && !ta.value.trim() && !extras.hasAttachments();
    sendBtn.replaceChildren(icon(stop ? 'stop' : 'arrowUp'));
    sendBtn.setAttribute('aria-label', stop ? t('session.composer.stop') : t('session.composer.send'));
    sendBtn.dataset.mode = stop ? 'stop' : 'send';
    sendBtn.disabled = !running && !ta.value.trim() && !extras.hasAttachments();
  };
  /**
   * Text that did not go out comes back in front of what was typed meanwhile.
   * @param {string} text
   */
  const putBack = (text) => {
    ta.value = [text, ta.value].filter((part) => part.trim()).join('\n');
    if (draftKey) writeMessageDraft(draftKey, ta.value);
    autosize();
    refreshSend();
  };
  const submit = async () => {
    const text = ta.value.trim();
    if (!text && !extras.hasAttachments()) return;
    voice.cancel();
    sentAt = Date.now();
    const sent = extras.take();
    if (text) pushPromptHistory(text);
    hpos = -1;
    ta.value = '';
    if (draftKey) writeMessageDraft(draftKey, '');
    autosize();
    refreshSend();
    const ok = await onSend(text, extras.payload(sent.images), extras.usable(sent.files));
    if (ok === false) {
      putBack(text);
      extras.restore(sent);
      refreshSend();
    } else extras.release(sent.images);
  };
  ta.addEventListener('input', () => {
    if (draftKey) writeMessageDraft(draftKey, ta.value);
    autosize();
    refreshSend();
  });
  let hpos = -1,
    draft = '';
  ta.addEventListener('input', () => {
    hpos = -1;
  });
  ta.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Tab' && e.shiftKey) {
      e.preventDefault();
      onCycleMode?.();
      return;
    }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
      const hist = readPromptHistory();
      const atStart = ta.selectionStart === 0 && ta.selectionEnd === 0,
        atEnd = ta.selectionStart === ta.value.length;
      if (e.key === 'ArrowUp' && (atStart || hpos >= 0) && hist.length && hpos < hist.length - 1) {
        e.preventDefault();
        if (hpos < 0) draft = ta.value;
        hpos += 1;
        ta.value = hist[hist.length - 1 - hpos] ?? '';
        ta.setSelectionRange(0, 0);
        autosize();
        refreshSend();
      } else if (e.key === 'ArrowDown' && hpos >= 0 && atEnd) {
        e.preventDefault();
        hpos -= 1;
        ta.value = hpos < 0 ? draft : (hist[hist.length - 1 - hpos] ?? '');
        autosize();
        refreshSend();
      }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });
  sendBtn.addEventListener('click', () => {
    if (!running || ta.value.trim() || extras.hasAttachments()) return void submit();
    // the button turns into Stop under the finger once a message is sent: a second tap right after is not a stop
    if (Date.now() - sentAt >= STOP_AFTER_SEND_MS) onStop();
  });
  if (draftKey) {
    ta.value = readMessageDraft(draftKey);
    queueMicrotask(autosize);
  }
  refreshSend();

  return {
    el,
    focus: () => ta.focus(),
    commandsCame: () => extras.commandsCame(),
    putBack,
    /**
     * A message taken back from the conversation, in front of what is typed.
     * @param {string} text
     * @param {ImagePayload[]} images
     */
    restore(text, images) {
      putBack(text);
      extras.restore({ images: images.map((im) => ({ ...im, url: imageSrc(im) })), files: [] });
      refreshSend();
      ta.focus();
    },
    /** @param {ComposerState} state */
    update({ session, profile, model = null, isRunning, modelText }) {
      running = isRunning;
      if (profile !== account || model !== modelOption || session.kind !== kind) {
        account = profile ?? null;
        modelOption = model;
        kind = session.kind;
        extras.repaint();
      }
      refreshSend();
      setLive(session.status === 'running' || session.status === 'waiting_approval' ? session.status : '');
      modelPill.replaceChildren(h('span', {}, modelText || session.model || t('session.pill.defaultModel')), icon('chevronDown'));
      modelPill.setAttribute('aria-label', `${t('session.pill.model')}: ${session.model}`);
      modePill.replaceChildren(h('span', {}, t(`newSession.modeShort.${session.permissionMode}`)), icon('chevronDown'));
      modePill.dataset.mode = session.permissionMode;
      modePill.setAttribute('aria-label', `${t('session.pill.mode')}: ${t(`session.mode.${session.permissionMode}`)}`);
      modePill.hidden = session.kind === 'chat';
      const turnMode = session.turnPermissionMode;
      const pending = !!turnMode && turnMode !== session.permissionMode && !modePill.hidden;
      modeNext.hidden = !pending;
      modeNext.textContent = pending ? t('session.pill.modeNext') : '';
      modeNext.title = pending
        ? t('session.pill.modeNextTitle', { mode: t(`session.mode.${turnMode}`), next: t(`session.mode.${session.permissionMode}`) })
        : '';
      if (pending) modePill.setAttribute('aria-describedby', modeNext.id);
      else modePill.removeAttribute('aria-describedby');
      const effort = session.effort ?? 'default';
      effortPill.replaceChildren(
        h('span', {}, effort === 'default' ? t('newSession.effortShort') : t(`newSession.efforts.${effort}`)),
        icon('chevronDown'),
      );
      effortPill.setAttribute('aria-label', t(`session.effort.${effort}`));
      effortPill.dataset.effort = effort;
      effortPill.hidden = session.kind === 'chat' || !hasEffort(profile);
    },
  };
}
