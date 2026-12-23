// The menus under the composer pills: model, permission mode and effort of a running session.

import { kindsFor } from '../../core/accounts-data.js';
import { openChoiceMenu } from '../../core/choice-menu.js';
import { EFFORTS, MODES } from '../../core/constants.js';
import { saveLast } from '../../core/last-choices.js';
import { t } from '../../core/ui.js';
import { openModelPicker } from '../model-picker.js';

/**
 * What sessions.update can change.
 * @typedef {Partial<Pick<Session, 'title' | 'permissionMode' | 'model' | 'effort' | 'browser' | 'computer' | 'archived' | 'autoCompact' | 'daybreak'>>} SessionPatch
 */

/**
 * @typedef {object} RunSettingsOptions
 * @property {import('./session-data.js').SessionData} data
 * @property {Store} store keeps the choice as the start of the next new session
 * @property {() => Promise<void>} loadModels
 * @property {(patch: SessionPatch) => void} update
 */

/** @param {RunSettingsOptions} options */
export function createRunSettings({ data, store, loadModels, update }) {
  /** @param {PermissionMode} mode */
  function setMode(mode) {
    if (mode === data.session?.permissionMode) return;
    update({ permissionMode: mode });
    saveLast(store, { mode });
  }

  return {
    /** @param {HTMLElement} anchor */
    async modelMenu(anchor) {
      if (!data.session) return;
      if (!data.models.length) await loadModels();
      const profile = data.profileOf(data.session.profileId);
      const kind = data.session.kind;
      // a session keeps its kind: only the models that can run it
      const models = data.models.filter((m) => kindsFor(profile, m)[kind].ok);
      const current = data.session.model;
      const known = !current || models.some((m) => m.id === current);
      openModelPicker(anchor, {
        models: known ? models : [{ id: current, label: current }, ...models],
        value: current,
        onSelect: (model) => {
          if (model !== data.session?.model) update({ model });
          saveLast(store, { profileId: data.session?.profileId, model }); // the next new session starts with it
        },
      });
    },
    /** @param {HTMLElement} anchor */
    effortMenu(anchor) {
      openChoiceMenu(anchor, {
        label: t('session.pill.effort'),
        rows: EFFORTS.map((effort) => ({
          value: effort,
          label: t(`newSession.efforts.${effort}`),
          checked: effort === (data.session?.effort ?? 'default'),
          onSelect: () => {
            if (effort !== (data.session?.effort ?? 'default')) update({ effort });
            saveLast(store, { effort });
          },
        })),
      });
    },
    /** @param {HTMLElement} anchor */
    modeMenu(anchor) {
      openChoiceMenu(anchor, {
        label: t('session.pill.mode'),
        rows: MODES.map((mode) => ({
          value: mode,
          label: t(`newSession.mode.${mode}`),
          checked: mode === data.session?.permissionMode,
          onSelect: () => setMode(mode),
        })),
      });
    },
    /** The keyboard shortcut steps through the modes, but never into bypass. */
    cycleMode() {
      const session = data.session;
      if (!session || session.kind === 'chat') return;
      /** @type {PermissionMode[]} */
      const order = MODES.filter((m) => m !== 'bypass');
      setMode(order[(order.indexOf(session.permissionMode) + 1) % order.length] ?? 'ask');
    },
  };
}
