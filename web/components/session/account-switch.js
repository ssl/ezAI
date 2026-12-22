// Transfer moves the session to another account; handover starts a new one there with a summary.
import { headroom, keepsConversation, PROVIDER_NAMES } from '../../core/accounts-data.js';
import { confirmDialog, pickDialog } from '../../core/dialogs.js';
import { pct } from '../../core/limits.js';
import { h, navigate, profileColorVar, t } from '../../core/ui.js';
import { openAccountMenu } from '../account-menu.js';

/** @typedef {'transfer' | 'handover'} SwitchKind */

/**
 * @typedef {object} AccountSwitchOptions
 * @property {Client} client
 * @property {string} id
 * @property {import('./session-data.js').SessionData} data
 * @property {<N extends HTMLElement>(node: N) => N} append
 * @property {import('./claude-tools.js').Notice} notice
 * @property {(e: unknown) => void} fail
 * @property {(session: Session) => void} onTransferred
 */

/** @param {AccountSwitchOptions} options */
export function createAccountSwitch({ client, id, data, append, notice, fail, onTransferred }) {
  let switching = false;

  /** @param {SwitchKind} kind */
  function pickTarget(kind) {
    const map = data.limitMap();
    const others = (kind === 'transfer' ? data.transferTargets() : data.otherUsable())
      .map((p) => ({ p, room: headroom(map.get(p.id), undefined, data.session?.model ?? null) }))
      .sort((a, b) => (b.room ?? -1) - (a.room ?? -1));
    return pickDialog({
      title: t(`session.${kind}.title`),
      message: t(`session.${kind}.pick`),
      options: others.map(({ p, room }) => ({
        id: p.id,
        dot: profileColorVar(p.color),
        label: room == null ? p.label : t('session.targetRoom', { name: p.label, free: pct(room) }),
      })),
    });
  }
  /** @param {string} to account id */
  function confirmTransfer(to) {
    const target = data.profileOf(to);
    const asText = !keepsConversation(data.profileOf(data.session?.profileId), target, data.session?.kind ?? 'code');
    return confirmDialog({
      title: t('session.transfer.title'),
      message: t(asText ? 'session.transfer.warnText' : 'session.transfer.warn', {
        profile: target?.label ?? to,
        provider: (target ? PROVIDER_NAMES[target.type] : null) ?? '',
      }),
      confirmLabel: t('session.actions.transfer'),
    });
  }
  /** @param {string} to account id */
  const handoverProgress = (to) =>
    h(
      'div',
      { 'data-part': 'working', 'data-kind': 'handover', role: 'status', 'aria-live': 'polite' },
      h('span', { 'data-part': 'working-dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')),
      h('span', {}, t('session.handover.progress', { profile: data.profileOf(to)?.label ?? to })),
    );

  /**
   * @param {SwitchKind} kind
   * @param {string | null} [preset] account id; asked when left out
   */
  async function start(kind, preset = null) {
    if (switching || !data.session) return;
    if (!(kind === 'transfer' ? data.transferTargets() : data.otherUsable()).length) {
      notice(t('session.noOtherProfiles'), 'warning');
      return;
    }
    const to = preset ?? (await pickTarget(kind));
    if (!to) return;
    if (kind === 'transfer' && !(await confirmTransfer(to))) return;
    switching = true;
    const progress = kind === 'handover' ? append(handoverProgress(to)) : null;
    try {
      const result = await client.request(`sessions.${kind}`, { id, toProfileId: to });
      if (kind === 'transfer') onTransferred(result);
      else navigate(`/s/${encodeURIComponent(result.id)}`);
    } catch (e) {
      fail(e);
    } finally {
      switching = false;
      progress?.remove();
    }
  }

  return {
    start,
    /** @param {HTMLElement} anchor */
    openMenu(anchor) {
      openAccountMenu(anchor, {
        profiles: data.profiles(),
        limits: data.limitMap(),
        value: data.session?.profileId,
        label: t('session.pill.profile'),
        kind: data.session?.kind,
        onSelect: (pid) => {
          if (pid !== data.session?.profileId) start('transfer', pid);
        },
        footer: [{ label: t('session.actions.handover'), onSelect: () => start('handover') }],
      });
    },
  };
}
