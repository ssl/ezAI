// Settings › Remote Tailscale access: off, on the tailnet (Serve) or on the internet (Funnel), the address, and the sign-in link as a QR code in a dialog on demand.

import { copyButton } from '../core/copy.js';
import { confirmDialog, showDialogWith } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { pageError } from '../core/page.js';
import { qrSvg } from '../core/qr.js';
import { tokenStore } from '../core/store.js';
import { h, t } from '../core/ui.js';

const DOWNLOAD_URL = 'https://tailscale.com/download';

/**
 * The state line, then what goes under it. The QR code holds the token, so it is drawn here from the one this browser
 * already has, only when asked, and dropped again when hidden or when the address changes.
 * @param {object} o
 * @param {Client} o.client
 * @param {(label: string, id: string, control: HTMLElement) => HTMLElement} o.row
 */
export function phoneAccess({ client, row }) {
  let alive = true;
  /** @type {TailscaleStatus | null} */
  let last = null;
  const state = h('p', { 'data-part': 'phone-state', 'aria-live': 'polite' }, t('common.loading'));
  const err = pageError();
  const link = h('a', { 'data-part': 'phone-link', target: '_blank', rel: 'noreferrer', hidden: true });
  /** @type {Record<'off' | 'tailnet' | 'internet', { serve: boolean, funnel: boolean }>} */
  const MODES = { off: { serve: false, funnel: false }, tailnet: { serve: true, funnel: false }, internet: { serve: true, funnel: true } };
  /** Funnel serves the tailnet as well, so the three are one choice. */
  const options = /** @type {(keyof typeof MODES)[]} */ (Object.keys(MODES)).map((m) =>
    h(
      'button',
      {
        type: 'button',
        class: 'ez-pill',
        'data-part': 'remote-mode-option',
        'data-mode': m,
        'aria-pressed': 'false',
        disabled: true,
        onclick: () => choose(m),
      },
      t(`settings.phone.modes.${m}`),
    ),
  );
  const modeGroup = h(
    'div',
    { 'data-part': 'remote-mode', role: 'group', id: 'set-phone-mode', 'aria-label': t('settings.phone.mode') },
    options,
  );
  /** @param {keyof typeof MODES} m */
  const paintMode = (m) => {
    for (const b of options) b.setAttribute('aria-pressed', String(b.dataset.mode === m));
  };
  /** @param {boolean} off */
  const lock = (off) => {
    for (const b of options) /** @type {HTMLButtonElement} */ (b).disabled = off;
  };

  /** @param {{ serve: boolean, funnel: boolean }} want */
  const apply = async (want) => {
    err.textContent = '';
    lock(true);
    state.textContent = t('settings.phone.applying');
    try {
      show(await client.request('tailscale.set', want));
    } catch (e) {
      if (!alive) return;
      err.textContent = errText(e);
      // the status carries the reason, with the link to sign in or to allow Serve or Funnel
      await load();
    }
  };
  /** @param {keyof typeof MODES} m */
  const choose = async (m) => {
    if (m === current()) return;
    if (
      m === 'internet' &&
      !(await confirmDialog({
        title: t('settings.phone.funnelTitle'),
        message: t('settings.phone.funnelText'),
        confirmLabel: t('settings.phone.funnelConfirm'),
        danger: true,
      }))
    )
      return;
    paintMode(m);
    await apply(MODES[m]);
  };
  /** @returns {keyof typeof MODES} */
  const current = () => (last?.funneled ? 'internet' : last?.served ? 'tailnet' : 'off');

  const address = h('a', { class: 'ez-mono', 'data-part': 'phone-url', target: '_blank', rel: 'noreferrer' });
  const copy = copyButton({
    text: () => last?.url ?? '',
    label: t('settings.phone.copy'),
    copied: t('session.copied'),
    part: 'phone-copy',
  });
  const addressRow = row(t('settings.phone.address'), 'set-phone-url', h('div', { 'data-part': 'phone-address' }, address, copy));
  const qrToggle = h(
    'button',
    { class: 'ez-btn', type: 'button', id: 'set-phone-code', 'data-part': 'phone-qr-toggle', onclick: () => showQr() },
    t('settings.phone.showCode'),
  );
  const codeRow = row(t('settings.phone.code'), 'set-phone-code', qrToggle);
  // shown once the status names an address
  addressRow.hidden = codeRow.hidden = true;
  /** The code holds the token: drawn only into the dialog, and gone with it. */
  const showQr = () => {
    const token = tokenStore.get();
    if (!last?.url || !token) return;
    showDialogWith({
      title: t('settings.phone.code'),
      part: 'phone-qr',
      closePart: 'phone-qr-close',
      body: qrSvg(`${last.url}/#token=${encodeURIComponent(token)}`, t('settings.phone.code')),
    });
  };

  /** @param {string | undefined} reason @param {string} url */
  const showLink = (reason, url) => {
    link.href = url;
    link.textContent = t(`settings.phone.links.${reason ?? 'failed'}`);
    link.hidden = false;
  };
  /** @param {TailscaleStatus} st */
  const show = (st) => {
    if (!alive) return;
    last = st;
    const ready = st.installed && st.loggedIn;
    paintMode(current());
    lock(!ready);
    state.dataset.state = !st.installed
      ? 'missing'
      : !st.state
        ? 'down'
        : !st.loggedIn
          ? 'signed-out'
          : st.funneled
            ? 'internet'
            : st.served
              ? 'tailnet'
              : 'off';
    state.textContent = t(`settings.phone.states.${state.dataset.state}`);
    addressRow.hidden = !st.url;
    if (st.url) {
      address.href = st.url;
      address.textContent = st.url.replace(/^https:\/\//, '');
    }
    codeRow.hidden = !st.served;
    link.hidden = true;
    if (!st.installed) showLink('not_installed', DOWNLOAD_URL);
    else if (st.loginUrl) showLink('logged_out', st.loginUrl);
    else if (st.error?.url) showLink(st.error.reason, st.error.url);
    if (st.error && !err.textContent) err.textContent = st.error.message;
  };
  const load = () =>
    client
      .request('tailscale.status')
      .then(show)
      .catch((/** @type {unknown} */ e) => {
        if (!alive) return;
        if (last) show(last);
        state.textContent = errText(e);
      });
  load();
  const off = client.on('tailscale.updated', (e) => show(e.status));

  return {
    state,
    body: [row(t('settings.phone.mode'), 'set-phone-mode', modeGroup), addressRow, codeRow, link, err],
    stop() {
      alive = false;
      off();
    },
  };
}
