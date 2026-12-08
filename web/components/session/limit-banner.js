import { headroom, roomiest } from '../../core/accounts-data.js';
import { h, icon, t } from '../../core/ui.js';

/**
 * `others` are the other accounts that can be used right now.
 * @param {{ session: Session, profileLabel: string, others: Profile[], limits: LimitsMap, onSwitch: (kind: 'transfer' | 'handover', profileId?: string) => void }} view
 * @returns {HTMLDivElement}
 */
export function limitBanner({ session, profileLabel, others, limits, onSwitch }) {
  const top = roomiest(others, limits, session.profileId);
  const best = top && (headroom(limits.get(top.id)) ?? 0) > 0.05 ? top : null; // never offer an account that is full too
  const none = !others.length;
  return h(
    'div',
    { 'data-part': 'limit-banner', role: 'alert' },
    h('div', {}, h('strong', {}, t('session.limit.title')), h('p', {}, t('session.limit.text', { profile: profileLabel }))),
    h(
      'div',
      { 'data-part': 'limit-actions' },
      best
        ? h(
            'button',
            {
              type: 'button',
              class: 'ez-btn',
              'data-variant': 'primary',
              'data-action': 'transfer-best',
              'data-profile': best.id,
              onclick: () => onSwitch('transfer', best.id),
            },
            icon('swap'),
            t('session.limit.transferBest', { profile: best.label }),
          )
        : null,
      h(
        'button',
        {
          type: 'button',
          class: 'ez-btn',
          'data-variant': best ? null : 'primary',
          'data-action': 'transfer',
          disabled: none,
          onclick: () => onSwitch('transfer'),
        },
        best ? null : icon('swap'),
        t('session.limit.transfer'),
      ),
      h(
        'button',
        { type: 'button', class: 'ez-btn', 'data-action': 'handover', disabled: none, onclick: () => onSwitch('handover') },
        t('session.limit.handover'),
      ),
    ),
  );
}
