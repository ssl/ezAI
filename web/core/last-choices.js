// What a new session starts with: whatever was picked last.

const KEY = 'ui.last';
/** @type {LastChoices | null} read from the store once per page load */
let cache = null;

/**
 * @param {Store} store
 * @returns {Promise<LastChoices>}
 */
export async function loadLast(store) {
  if (cache) return copy(cache);
  /** @type {unknown} */
  let stored = null;
  try {
    stored = await store.get(KEY);
  } catch {
    stored = null;
  }
  const v = stored && typeof stored === 'object' ? /** @type {Partial<LastChoices>} */ (stored) : {};
  /** @type {LastChoices} */
  const loaded = { ...v, models: { ...(v.models ?? {}) } };
  if (v.kinds) loaded.kinds = { ...v.kinds };
  cache = loaded;
  return copy(loaded);
}
/** @param {LastChoices} v */
const copy = (v) => ({ ...v, models: { ...v.models }, ...(v.kinds ? { kinds: { ...v.kinds } } : {}) });

/** @type {Promise<void>} saves run in sequence so two quick ones both land */
let saving = Promise.resolve();

/**
 * `patch.model` and `patch.kind` are stored under the profile.
 * @param {Store} store
 * @param {LastChoicesPatch} patch
 */
export function saveLast(store, patch) {
  saving = saving.then(() => apply(store, patch));
  return saving;
}

/**
 * @param {Store} store
 * @param {LastChoicesPatch} patch
 */
async function apply(store, patch) {
  const cur = await loadLast(store);
  const { model, kind, ...rest } = patch;
  const next = { ...copy(cur), ...rest };
  const pid = patch.profileId ?? cur.profileId;
  if (model && pid) next.models[pid] = model;
  if (kind && pid) next.kinds = { ...next.kinds, [pid]: kind };
  cache = next;
  try {
    await store.set(KEY, next);
  } catch {
    /* best effort */
  }
}
