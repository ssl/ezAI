// What a new session starts with: whatever was picked last.

const KEY = 'ui.last';
/** @type {LastChoices | null} read from the store once per page load */
let cache = null;

/**
 * @param {Store} store
 * @returns {Promise<LastChoices>}
 */
export async function loadLast(store) {
  if (cache) return { ...cache, models: { ...cache.models } };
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
  cache = loaded;
  return { ...loaded, models: { ...loaded.models } };
}

/** @type {Promise<void>} saves run in sequence so two quick ones both land */
let saving = Promise.resolve();

/**
 * `patch.model` is stored under the profile.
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
  const { model, ...rest } = patch;
  const next = { ...cur, ...rest, models: { ...cur.models } };
  const pid = patch.profileId ?? cur.profileId;
  if (model && pid) next.models[pid] = model;
  cache = next;
  try {
    await store.set(KEY, next);
  } catch {
    /* best effort */
  }
}
