// Settings › Phone access: Tailscale Serve and Funnel, the address, and the sign-in link as a QR code on demand.

import { copyButton } from '../core/copy.js';
import { confirmDialog } from '../core/dialogs.js';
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
  /** @param {(on: boolean) => Promise<void>} change @param {string} id @param {string} part */
  const toggle = (id, part, change) => {
    const input = h('input', {
      class: 'ez-switch',
      type: 'checkbox',
      role: 'switch',
      id,
      'data-part': part,
      disabled: true,
      onchange: () => change(input.checked),
    });
    return /** @type {HTMLInputElement} */ (input);
  };

  /** @param {{ serve: boolean, funnel: boolean }} want */
  const apply = async (want) => {
    err.textContent = '';
    serve.disabled = funnel.disabled = true;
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
  const serve = toggle('set-phone-serve', 'phone-serve', (on) => apply({ serve: on, funnel: on && funnel.checked }));
  const funnel = toggle('set-phone-funnel', 'phone-funnel', async (on) => {
    if (
      on &&
      !(await confirmDialog({
        title: t('settings.phone.funnelTitle'),
        message: t('settings.phone.funnelText'),
        confirmLabel: t('settings.phone.funnelConfirm'),
        danger: true,
      }))
    ) {
      funnel.checked = false;
      return;
    }
    await apply({ serve: on || serve.checked, funnel: on });
  });

  const address = h('a', { class: 'ez-mono', 'data-part': 'phone-url', target: '_blank', rel: 'noreferrer' });
  const copy = copyButton({
    text: () => last?.url ?? '',
    label: t('settings.phone.copy'),
    copied: t('session.copied'),
    part: 'phone-copy',
  });
  const addressRow = row(t('settings.phone.address'), 'set-phone-url', h('div', { 'data-part': 'phone-address' }, address, copy));
  const qrBox = h('div', { 'data-part': 'phone-qr', id: 'set-phone-qr', hidden: true });
  const qrToggle = h(
    'button',
    {
      class: 'ez-btn',
      type: 'button',
      id: 'set-phone-code',
      'data-part': 'phone-qr-toggle',
      'aria-expanded': 'false',
      'aria-controls': 'set-phone-qr',
      onclick: () => (qrBox.hidden ? showQr() : hideQr()),
    },
    t('settings.phone.showCode'),
  );
  const codeRow = row(t('settings.phone.code'), 'set-phone-code', qrToggle);
  // shown once the status names an address
  addressRow.hidden = codeRow.hidden = true;
  const showQr = () => {
    const token = tokenStore.get();
    if (!last?.url || !token) return;
    qrBox.replaceChildren(qrSvg(`${last.url}/#token=${encodeURIComponent(token)}`, t('settings.phone.code')));
    qrBox.hidden = false;
    qrToggle.setAttribute('aria-expanded', 'true');
    qrToggle.textContent = t('settings.phone.hideCode');
  };
  const hideQr = () => {
    qrBox.replaceChildren();
    qrBox.hidden = true;
    qrToggle.setAttribute('aria-expanded', 'false');
    qrToggle.textContent = t('settings.phone.showCode');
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
    if (st.url !== last?.url || !st.served) hideQr();
    last = st;
    const ready = st.installed && st.loggedIn;
    serve.checked = st.served;
    funnel.checked = st.funneled;
    serve.disabled = funnel.disabled = !ready;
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
    body: [
      row(t('settings.phone.serve'), 'set-phone-serve', serve),
      row(t('settings.phone.funnel'), 'set-phone-funnel', funnel),
      addressRow,
      codeRow,
      qrBox,
      link,
      err,
    ],
    stop() {
      alive = false;
      off();
      hideQr();
    },
  };
}
