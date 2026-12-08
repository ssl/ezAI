import { confirmDialog, promptDialog } from '../../core/dialogs.js';
import { navigate, t } from '../../core/ui.js';
import { openMcpMenu, rewindFiles } from './claude-tools.js';
import { exportChat } from './export.js';

/**
 * @typedef {object} SessionActionsOptions
 * @property {Client} client
 * @property {string} id
 * @property {import('./session-data.js').SessionData} data
 * @property {ReturnType<typeof import('./tasks-bar.js').createTasksBar>} tasks
 * @property {HTMLElement} fallbackAnchor where a menu hangs when the actions button is not on screen
 * @property {import('./claude-tools.js').Notice} notice
 * @property {(e: unknown) => void} fail
 * @property {(patch: import('./run-settings.js').SessionPatch) => Promise<void>} update
 * @property {() => void} interrupt
 * @property {(kind: import('./account-switch.js').SwitchKind) => void} startSwitch
 */

/** @param {SessionActionsOptions} options */
export function createSessionActions({ client, id, data, tasks, fallbackAnchor, notice, fail, update, interrupt, startSwitch }) {
  async function closeProcess() {
    const active = tasks.activeCount();
    const label = t('session.actions.closeProcess');
    if (
      active &&
      !(await confirmDialog({ title: label, message: t('session.closeProcess.confirm', { n: active }), confirmLabel: label, danger: true }))
    )
      return;
    try {
      await client.request('sessions.close', { id });
    } catch (e) {
      fail(e);
    }
  }
  async function rename() {
    if (!data.session) return;
    const title = await promptDialog({ title: t('session.rename.title'), label: t('session.rename.label'), value: data.session.title });
    // the title may have changed while the dialog was open
    if (title && title !== data.session?.title) await update({ title });
  }
  const toggleArchive = () => update({ archived: !data.session?.archived });
  async function remove() {
    const sure = await confirmDialog({
      title: t('session.actions.delete'),
      message: t('session.delete.confirm'),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!sure) return;
    try {
      await client.request('sessions.delete', { id });
      navigate('/');
    } catch (e) {
      fail(e);
    }
  }
  async function exportMarkdown() {
    try {
      if (data.session) await exportChat(client, data.session, data.profiles());
    } catch (e) {
      fail(e);
    }
  }
  const openMcp = () =>
    openMcpMenu({
      client,
      id,
      notice,
      anchor: /** @type {HTMLElement | null} */ (document.querySelector('[data-part="session-actions"]')) ?? fallbackAnchor,
    });

  return {
    rename,
    toggleArchive,
    exportMarkdown,
    openMcp,
    /** @param {string} messageId */
    rewind(messageId) {
      if (data.running()) {
        notice(t('session.rewind.running'), 'warning');
        return;
      }
      rewindFiles({ client, id, messageId, notice });
    },
    menuItems() {
      /** @type {(import('../../core/dialogs.js').MenuItem | null)[]} */
      const items = [
        data.running() ? { label: t('session.actions.interrupt'), onSelect: interrupt } : null,
        tasks.alive() ? { label: t('session.actions.closeProcess'), onSelect: closeProcess } : null,
        { label: t('session.actions.rename'), onSelect: rename },
        data.isClaude() ? { label: t('session.actions.mcp'), onSelect: openMcp } : null,
        { label: t('session.actions.export'), onSelect: exportMarkdown },
        { label: t('session.actions.transfer'), onSelect: () => startSwitch('transfer') },
        { label: t('session.actions.handover'), onSelect: () => startSwitch('handover') },
        { label: t(data.session?.archived ? 'session.actions.unarchive' : 'session.actions.archive'), onSelect: toggleArchive },
        { separator: true },
        { label: t('session.actions.delete'), danger: true, onSelect: remove },
      ];
      return items.filter((item) => item !== null);
    },
  };
}
