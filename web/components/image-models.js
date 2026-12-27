// The image models: what is on this computer, what can be downloaded, and which one makes the pictures.

import { confirmDialog } from '../core/dialogs.js';
import { errText } from '../core/errors.js';
import { fmtBytes } from '../core/format.js';
import { iconAction, joinMeta, listRow, rowIcon, rowList } from '../core/page.js';
import { keepFocus } from '../core/refocus.js';
import { h, t } from '../core/ui.js';
import { FIT_TONE } from './model-store.js';

/** @param {ImageStatus} s @param {string} id @returns {string | null} how far the download of a model is */
export const downloadText = (s, id) =>
  s.download?.id === id ? `${Math.floor((s.download.received / Math.max(1, s.download.total)) * 100)}%` : null;

/**
 * @param {{ client: ViewContext['client'], shown?: (s: ImageStatus) => ImageModel[] }} o `shown` picks the models to list; all by default
 */
export function imageModels({ client, shown = (s) => s.models }) {
  const msg = h('p', { class: 'ez-error', role: 'alert', 'data-part': 'store-error' });
  const list = h('div', { 'data-part': 'store-body' }, h('p', { class: 'ez-faint' }, t('common.loading')));
  const el = h('div', { 'data-part': 'image-models' }, msg, list);

  /** @param {() => Promise<unknown>} fn */
  const act = async (fn) => {
    msg.textContent = '';
    try {
      await fn();
    } catch (e) {
      msg.textContent = errText(e);
    }
  };

  /** @param {ImageModel} m @param {ImageStatus} s */
  function row(m, s) {
    const busy = downloadText(s, m.id);
    const blocked = m.fit === 'too_big' || m.fit === 'no_space' || s.engine === 'unsupported';
    /** @type {HChild[]} */
    let actions;
    if (busy !== null)
      actions = [
        h('span', { class: 'ez-faint', 'data-part': 'image-model-progress' }, busy),
        iconAction('image-model-stop', 'x', `${t('images.stop')}: ${m.name}`, () => act(() => client.request('images.stopInstall'))),
      ];
    else if (m.installed)
      actions = [
        s.model === m.id
          ? h('span', { class: 'ez-badge', 'data-tone': 'success', 'data-part': 'image-model-current' }, t('images.current'))
          : h(
              'button',
              {
                class: 'ez-btn',
                type: 'button',
                'data-part': 'image-model-use',
                onclick: () => act(() => client.request('images.set', { model: m.id })),
              },
              t('images.use'),
            ),
        iconAction('image-model-remove', 'trash', `${t('models.delete')}: ${m.name}`, async () => {
          const yes = await confirmDialog({
            title: t('models.deleteTitle'),
            message: t('models.confirmDelete', { name: m.name }),
            confirmLabel: t('models.delete'),
            danger: true,
          });
          if (yes) act(() => client.request('images.remove', { id: m.id }));
        }),
      ];
    else
      actions = [
        h(
          'button',
          {
            class: 'ez-btn',
            type: 'button',
            'data-part': 'image-model-get',
            'aria-label': `${t('models.pull')}: ${m.name}`,
            disabled: blocked || s.download !== null,
            onclick: () => act(() => client.request('images.install', { id: m.id })),
          },
          t('models.pull'),
        ),
      ];
    return listRow({
      part: 'image-model',
      tag: 'div',
      attrs: { 'data-model': m.id, 'data-installed': String(m.installed) },
      lead: rowIcon('image'),
      title: h('strong', { 'data-part': 'store-name' }, m.name),
      meta: h(
        'p',
        {},
        joinMeta([
          fmtBytes(m.size),
          t(m.edits ? 'images.makesAndEdits' : 'images.makes'),
          h('a', { href: m.licenseUrl, target: '_blank', rel: 'noopener noreferrer' }, m.license),
        ]),
      ),
      aside:
        m.installed || m.fit === 'unknown'
          ? null
          : h('span', { class: 'ez-badge', 'data-tone': FIT_TONE[m.fit] }, t(`models.store.fit.${m.fit}`)),
      actions,
    });
  }

  return {
    el,
    /** @param {ImageStatus} s */
    update(s) {
      msg.textContent = s.engine === 'unsupported' ? t('images.unsupported') : (s.error ?? '');
      keepFocus(list, 'data-model', () => list.replaceChildren(rowList('image-model-list', ...shown(s).map((m) => row(m, s)))));
    },
  };
}
