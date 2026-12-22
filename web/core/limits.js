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
 * The weekly window of the models that have usage of their own (Fable); Claude Code names it overage-included.
 * @param {LimitWindow} w
 */
export const isFableWindow = (w) => /_overage_included$/.test(w.key);
/** @param {string | null | undefined} model */
export const isFableModel = (model) => /(^|-)fable(-|$|\[)/.test(model ?? '');

/**
 * The window for a small badge: five_hour if present, otherwise the fullest one; Fable's own only when it is all there is.
 * @param {LimitWindow[] | null | undefined} windows
 * @returns {LimitWindow | null}
 */
export function headlineWindow(windows) {
  if (!windows?.length) return null;
  const general = windows.filter((w) => !isFableWindow(w));
  const pool = general.length ? general : windows;
  return pool.find((w) => w.key === 'five_hour') ?? [...pool].sort((a, b) => (b.utilization ?? 0) - (a.utilization ?? 0))[0] ?? null;
}
/**
 * Every window, Fable's own last.
 * @param {LimitWindow[] | null | undefined} windows
 */
export const shownWindows = (windows) => [
  ...(windows ?? []).filter((w) => !isFableWindow(w)),
  ...(windows ?? []).filter((w) => isFableWindow(w)),
];
/**
 * The windows a request on `model` counts toward: Fable's own only for a Fable model.
 * @param {LimitWindow[] | null | undefined} windows
 * @param {string | null} [model]
 */
export const windowsFor = (windows, model = null) => (windows ?? []).filter((w) => !isFableWindow(w) || isFableModel(model));
/** @param {string} key */
export const windowLabel = (key) => {
  const k = `usage.limits.windows.${key}`;
  const s = t(k);
  return s === k ? key : s;
};
