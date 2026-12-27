// The part of the address after the "?" of the hash: filters and tabs, so a reload or a link keeps them.

export const readQuery = () => new URLSearchParams(location.hash.split('?')[1] ?? '');

/** Sets these, removes the empty ones and leaves the others. @param {Record<string, string | null>} values */
export function writeQuery(values) {
  const p = readQuery();
  for (const [k, v] of Object.entries(values)) {
    if (v) p.set(k, v);
    else p.delete(k);
  }
  const path = location.hash.replace(/^#/, '').split('?')[0];
  const qs = p.toString();
  history.replaceState(history.state, '', `#${path}${qs ? `?${qs}` : ''}`);
}
