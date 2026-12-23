import { confirmDialog, openMenu, promptDialog } from '../../core/dialogs.js';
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
 * @property {(messageId: string) => number} laterTurns how many user messages on screen come after this message
 * @property {(res: UndoResult) => void} onUndone
 * @property {() => boolean} autoCompactDefault the setting autoCompact, which a session follows until it is switched here
 * @property {() => boolean} computerAllowed computer use is supported here and on in Settings
 * @property {() => boolean} daybreakDefault the account's Daybreak, which a ChatGPT session follows until it is switched here
 */

/** @param {SessionActionsOptions} options */
export function createSessionActions({
  client,
  id,
  data,
  tasks,
  fallbackAnchor,
  notice,
  fail,
  update,
  interrupt,
  startSwitch,
  laterTurns,
  onUndone,
  autoCompactDefault,
  computerAllowed,
  daybreakDefault,
}) {
  /**
   * Takes the conversation back to before the user message `messageId` (or the turn of another message); asks first when that
   * takes more than the last turn.
   * @param {string} messageId
   * @param {boolean} [asked]
   */
  async function undo(messageId, asked = false) {
    const later = laterTurns(messageId);
    if (
      later &&
      !asked &&
      !(await confirmDialog({
        title: t('session.undo.here'),
        message: t('session.undo.confirm', { n: later + 1 }),
        confirmLabel: t('session.undo.do'),
        danger: true,
      }))
    )
      return;
    try {
      onUndone(await client.request('sessions.undoTo', { id, messageId }));
    } catch (e) {
      fail(e);
    }
  }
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
  const autoCompactOn = () => data.session?.autoCompact ?? autoCompactDefault();
  const toggleAutoCompact = () => update({ autoCompact: !autoCompactOn() });
  const toggleComputer = () => update({ computer: !data.session?.computer });
  const daybreakOn = () => data.session?.daybreak ?? daybreakDefault();
  const toggleDaybreak = () => update({ daybreak: !daybreakOn() });
  /** @returns {import('../../core/dialogs.js').MenuItem | null} */
  const daybreakItem = () => {
    const d = data.daybreak();
    if (!d) return null;
    if (!d.offered) return { label: t('session.actions.daybreakNotOffered'), disabled: true };
    return { label: t(daybreakOn() ? 'session.actions.daybreakOff' : 'session.actions.daybreakOn'), onSelect: toggleDaybreak };
  };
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
    /**
     * The conversation, the files (Claude Code) or both, back to a user message.
     * @param {string} messageId
     * @param {HTMLElement} anchor
     */
    rewind(messageId, anchor) {
      if (data.running()) {
        notice(t('session.rewind.running'), 'warning');
        return;
      }
      if (!data.isClaude()) {
        undo(messageId);
        return;
      }
      const both = async () => {
        const files = await rewindFiles({ client, id, messageId, notice, withConversation: true });
        if (files !== 'stopped') undo(messageId, files === 'done');
      };
      openMenu(anchor, [
        { label: t('session.undo.here'), onSelect: () => undo(messageId) },
        { label: t('session.rewind.title'), onSelect: () => rewindFiles({ client, id, messageId, notice }) },
        { label: t('session.undo.both'), onSelect: both },
      ]);
    },
    /** @param {string} messageId */
    undo(messageId) {
      if (data.running()) {
        notice(t('session.rewind.running'), 'warning');
        return;
      }
      undo(messageId);
    },
    menuItems() {
      /** @type {(import('../../core/dialogs.js').MenuItem | null)[]} */
      const items = [
        data.running() ? { label: t('session.actions.interrupt'), onSelect: interrupt } : null,
        tasks.alive() ? { label: t('session.actions.closeProcess'), onSelect: closeProcess } : null,
        { label: t('session.actions.rename'), onSelect: rename },
        data.isClaude() ? { label: t('session.actions.mcp'), onSelect: openMcp } : null,
        data.autoCompacts()
          ? {
              label: t(autoCompactOn() ? 'session.actions.autoCompactOff' : 'session.actions.autoCompactOn'),
              onSelect: toggleAutoCompact,
            }
          : null,
        data.isClaude() && data.session?.kind === 'code' && computerAllowed()
          ? { label: t(data.session.computer ? 'computer.turnOff' : 'computer.turnOn'), onSelect: toggleComputer }
          : null,
        daybreakItem(),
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
