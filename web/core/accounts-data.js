import { absReset, pct, relReset, shownWindows, windowLabel } from './limits.js';
import { h, t } from './ui.js';

/** @type {Record<ProfileType, string>} */
export const PROVIDER_NAMES = { claude: 'Claude', chatgpt: 'ChatGPT', google: 'Google', ollama: 'Ollama' };
/** @param {Profile} p */
export const usable = (p) => p.type === 'ollama' || p.hasSecret;
/**
 * An account that is not loaded yet counts as one that takes images.
 * @param {Pick<Profile, 'images'> | null | undefined} p
 */
export const takesImages = (p) => p?.images !== false;

/**
 * A window whose reset time has passed is empty again.
 * @param {LimitWindow} w
 * @param {number} now
 */
const used = (w, now) => (w.resetsAt && new Date(w.resetsAt).getTime() <= now ? 0 : w.utilization);

/**
 * Share of the fullest window still free (0..1), or null when nothing has been measured.
 * @param {LimitWindow[] | null | undefined} windows
 * @param {number} [now]
 * @returns {number | null}
 */
export function headroom(windows, now = Date.now()) {
  const values = (windows ?? []).map((w) => used(w, now)).filter((v) => typeof v === 'number');
  return values.length ? Math.max(0, 1 - Math.max(...values)) : null;
}

/**
 * The usable account with the most room; null when fewer than two can be compared.
 * @param {Profile[]} profiles
 * @param {LimitsMap} limits
 * @param {string | null} [exclude] account id to leave out; then one other is enough
 * @returns {Profile | null}
 */
export function roomiest(profiles, limits, exclude = null) {
  const measured = profiles
    .filter((p) => p.id !== exclude && usable(p))
    .map((p) => ({ p, room: headroom(limits.get(p.id)) }))
    .filter((x) => x.room != null);
  if (measured.length < (exclude ? 1 : 2)) return null;
  return measured.sort((a, b) => (b.room ?? 0) - (a.room ?? 0))[0]?.p ?? null;
}

/**
 * `onChange` fires after the first load and on every update.
 * @param {Client} client
 * @param {(limits: LimitsMap) => void} onChange
 * @returns {LimitsWatch}
 */
export function watchLimits(client, onChange) {
  /** @type {LimitsMap} */
  const limits = new Map();
  let alive = true;
  const load = () =>
    client
      .request('profiles.limits')
      .then((list) => {
        if (!alive) return;
        for (const l of list) limits.set(l.profileId, l.windows);
        onChange(limits);
      })
      .catch(() => {});
  const offs = [
    client.on('profile.limits', (e) => {
      limits.set(e.profileId, e.windows);
      if (alive) onChange(limits);
    }),
    client.on('reconnected', load),
  ];
  load();
  return {
    limits,
    dispose: () => {
      alive = false;
      for (const off of offs) off?.();
    },
  };
}

/**
 * Meters per subscription window, or one line saying why there are none.
 * @param {Profile} profile
 * @param {LimitWindow[] | null | undefined} windows
 */
export function windowsView(profile, windows) {
  if (profile.type === 'ollama') return h('p', { 'data-part': 'window-note' }, t('accounts.noLimit'));
  if (!usable(profile)) return h('p', { 'data-part': 'window-note' }, t('accounts.signedOut'));
  const now = Date.now();
  const shown = shownWindows(windows)
    .filter((w) => typeof w.utilization === 'number')
    .slice(0, 3);
  if (!shown.length)
    return h('p', { 'data-part': 'window-note' }, t(profile.type === 'google' ? 'accounts.notReported' : 'accounts.notMeasured'));
  return h(
    'div',
    { 'data-part': 'windows' },
    shown.map((w) => {
      const u = used(w, now) ?? 0;
      return h(
        'div',
        { 'data-part': 'window', title: w.resetsAt ? `${relReset(w.resetsAt)} (${absReset(w.resetsAt)})` : relReset(w.resetsAt) },
        h('span', { 'data-part': 'window-head' }, h('span', {}, windowLabel(w.key)), h('b', {}, pct(u))),
        h(
          'span',
          {
            class: 'ez-meter',
            'data-level': u > 0.9 ? 'high' : u > 0.7 ? 'mid' : 'low',
            role: 'meter',
            'aria-label': windowLabel(w.key),
            'aria-valuemin': '0',
            'aria-valuemax': '100',
            'aria-valuenow': String(Math.round(u * 100)),
          },
          h('i', { style: { width: `${Math.min(100, u * 100)}%` } }),
        ),
        h('span', { 'data-part': 'window-reset' }, relReset(w.resetsAt)),
      );
    }),
  );
}
