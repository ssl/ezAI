// The account and model a routine or an agent runs on: the same two controls in both sheets. Both run code sessions.

import { kindsFor } from '../core/accounts-data.js';
import { selectField } from '../core/select.js';
import { reasonText } from '../core/session-kind.js';
import { h, icon, profileColorVar } from '../core/ui.js';
import { modelLabel, openModelPicker } from './model-picker.js';

/** @type {Map<string, ModelOption[]>} */
const cache = new Map(); // profileId -> models, for as long as the page lives

/**
 * @typedef {object} RunFieldsOptions
 * @property {string | null} [profileId] the account to start on (default: the first one)
 * @property {string} [model]
 * @property {string} profilePart data-part of the account select
 * @property {string} modelPart data-part of the model button
 * @property {string} idPrefix the controls get the ids `<prefix>-profile` and `<prefix>-model`
 */
/**
 * @typedef {object} RunFields
 * @property {SelectFieldElement} profile
 * @property {HTMLButtonElement} model
 * @property {() => { profileId: string, model: string }} value
 * @property {() => string} picked
 */

/**
 * `picked()` skips the automatic pick for an empty model, so an untouched form stays untouched.
 * @param {ViewContext} ctx
 * @param {RunFieldsOptions} options
 * @returns {RunFields}
 */
export function runFields(ctx, { profileId, model = '', profilePart, modelPart, idPrefix }) {
  const { client, state } = ctx;
  const profiles = state.get().profiles;
  const profile = selectField({
    id: `${idPrefix}-profile`,
    'data-part': profilePart,
    options: profiles.map((p) => ({ value: p.id, label: p.label, dot: profileColorVar(p.color) })),
  });
  profile.value = profileId ?? profiles[0]?.id ?? '';
  let value = model,
    touched = false;
  /** @type {import('./model-picker.js').PickerModel[]} */
  let list = [];
  const btn = h('button', {
    type: 'button',
    class: 'ez-select',
    id: `${idPrefix}-model`,
    'data-part': modelPart,
    'aria-haspopup': 'menu',
    onclick: () =>
      openModelPicker(btn, {
        models: list,
        value: value || 'default',
        onSelect: (m) => {
          value = m === 'default' ? '' : m;
          touched = true;
          paint();
        },
      }),
  });
  const paint = () => {
    btn.value = value;
    btn.replaceChildren(h('span', { 'data-part': 'select-text' }, modelLabel(list, value)), icon('chevronDown'));
  };
  const load = async () => {
    const id = profile.value;
    if (!id) return;
    let models = cache.get(id);
    if (!models) {
      try {
        models = await client.request('profiles.models', { id });
        cache.set(id, models);
      } catch {
        // an unknown list says nothing about the saved model, and the next sheet asks again
        if (profile.value === id) list = [];
        return;
      }
    }
    if (profile.value !== id) return;
    const account = state.get().profiles.find((p) => p.id === id);
    /** @type {import('./model-picker.js').PickerModel[]} */
    const offered = models.map((m) => {
      const code = kindsFor(account, m).code;
      return code.ok ? m : { ...m, unavailable: reasonText(code.reason, account, m), disabled: true };
    });
    // a saved model the account no longer offers stays as it is until the user picks another
    list = value && !offered.some((m) => m.id === value) ? [{ id: value, label: value }, ...offered] : offered;
    if (!value) {
      const first = list.find((m) => !m.disabled);
      value = first?.id === 'default' ? '' : (first?.id ?? '');
    }
    paint();
  };
  paint();
  profile.addEventListener('change', () => {
    value = '';
    paint();
    load();
  }); // a model belongs to its account: pick again from its list
  load();
  return { profile, model: btn, value: () => ({ profileId: profile.value, model: value }), picked: () => (touched ? value : model) };
}
