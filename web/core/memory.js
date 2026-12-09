// Memory blocks as the app reads them: which apply to an account, and the list in another order.

/**
 * The enabled blocks that sessions of this account are told, in order.
 * @param {MemoryBlock[] | null | undefined} blocks
 * @param {string} profileId
 * @returns {MemoryBlock[]}
 */
export function blocksFor(blocks, profileId) {
  return (blocks ?? []).filter((b) => b.enabled && (b.scope === 'all' || b.scope.includes(profileId)));
}

/**
 * The ids with one of them moved `by` places, kept inside the list; null when it cannot move that way.
 * @param {string[]} ids
 * @param {string} id
 * @param {number} by
 * @returns {string[] | null}
 */
export function moveId(ids, id, by) {
  const from = ids.indexOf(id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= ids.length || by === 0) return null;
  const next = ids.filter((x) => x !== id);
  next.splice(to, 0, id);
  return next;
}

/**
 * The accounts of a scope that still exist, in the order of `profiles`; 'all' for every account.
 * @param {AccountScope} scope
 * @param {Pick<Profile, 'id'>[]} profiles
 * @returns {'all' | string[]}
 */
export function scopeIds(scope, profiles) {
  if (scope === 'all') return 'all';
  return profiles.filter((p) => scope.includes(p.id)).map((p) => p.id);
}
