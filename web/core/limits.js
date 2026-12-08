// Subscription-limit formatting.
import { fmtDateTime, fmtRelative } from './format.js';
import { t } from './ui.js';

/** @param {number | null | undefined} u a share 0..1 */
export const pct = (u) => (typeof u === 'number' ? `${Math.round(u * 100)}%` : '–');

/**
 * @param {string | null | undefined} iso
 * @param {number} [now]
 */
export function relReset(iso, now = Date.now()) {
  if (!iso) return t('usage.limits.resetUnknown');
  if (!(new Date(iso).getTime() - now > 60_000)) return t('usage.limits.resets', { when: t('usage.limits.past') });
  return t('usage.limits.resets', { when: fmtRelative(iso, now) });
}
/** @param {string | null | undefined} iso */
export const absReset = (iso) => (iso ? fmtDateTime(iso) : '');

/**
 * The window for a small badge: five_hour if present, otherwise the fullest one.
 * @param {LimitWindow[] | null | undefined} windows
 * @returns {LimitWindow | null}
 */
export function headlineWindow(windows) {
  if (!windows?.length) return null;
  return windows.find((w) => w.key === 'five_hour') ?? [...windows].sort((a, b) => (b.utilization ?? 0) - (a.utilization ?? 0))[0] ?? null;
}
/**
 * The overage window repeats the 7-day window with extra usage counted in, so it is left out.
 * @param {LimitWindow[] | null | undefined} windows
 */
export const shownWindows = (windows) => (windows ?? []).filter((w) => !/_overage_included$/.test(w.key));
/** @param {string} key */
export const windowLabel = (key) => {
  const k = `usage.limits.windows.${key}`;
  const s = t(k);
  return s === k ? key : s;
};
