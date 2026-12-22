// Numbers, dates and durations in the language of the page, never the language of the browser.
import { t, uiLang } from './ui.js';

/**
 * @param {number | null | undefined} n
 * @param {Intl.NumberFormatOptions} [opts]
 * @returns {string}
 */
export const fmtNumber = (n, opts) => Number(n || 0).toLocaleString(uiLang(), opts);

/** @type {Intl.DateTimeFormatOptions} */
const DATE_TIME = { dateStyle: 'medium', timeStyle: 'short' };

/**
 * @param {string | number | Date} when
 * @param {Intl.DateTimeFormatOptions} [opts]
 * @returns {string}
 */
export const fmtDateTime = (when, opts = DATE_TIME) => new Date(when).toLocaleString(uiLang(), opts);

/**
 * "in 30 hours", "in 3 days": hours below two days, then whole days.
 * @param {string | number | Date} when
 * @param {number} [now]
 * @returns {string}
 */
export function fmtRelative(when, now = Date.now()) {
  const diff = new Date(when).getTime() - now;
  const abs = Math.abs(diff);
  // rounded days are a duration, so words like "tomorrow" would name the wrong calendar day
  if (abs >= 172_800_000) return new Intl.RelativeTimeFormat(uiLang(), { numeric: 'always' }).format(Math.round(diff / 86_400_000), 'day');
  const rtf = new Intl.RelativeTimeFormat(uiLang(), { numeric: 'auto' });
  if (abs >= 3_600_000) return rtf.format(Math.round(diff / 3_600_000), 'hour');
  if (abs >= 60_000) return rtf.format(Math.round(diff / 60_000), 'minute');
  return rtf.format(0, 'second');
}

/**
 * @param {number} seconds
 * @returns {string}
 */
export const elapsed = (seconds) =>
  seconds < 60
    ? t('session.elapsed.seconds', { s: seconds })
    : t('session.elapsed.minutes', { m: Math.floor(seconds / 60), s: seconds % 60 });

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
/**
 * 1024-based, with one decimal below 100 of a unit.
 * @param {number} n
 * @returns {string}
 */
export function fmtBytes(n) {
  let i = 0;
  // rounded before the unit is chosen, so 1023.96 KB reads 1.0 MB and not 1,024 KB
  /** @param {number} x */
  const shown = (x) => (x >= 100 || i === 0 ? Math.round(x) : Math.round(x * 10) / 10);
  while (shown(n) >= 1024 && i < UNITS.length - 1) {
    n /= 1024;
    i++;
  }
  const digits = shown(n) >= 100 || i === 0 ? 0 : 1;
  return `${fmtNumber(shown(n), { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${UNITS[i]}`;
}

export const KIB = 1024;
export const MIB = KIB * KIB;

/**
 * A size limit in the largest unit that keeps it whole: '25 MB', '100 KB'.
 * @param {number} n
 */
export function fmtLimit(n) {
  let i = 0;
  while (n >= 1024 && n % 1024 === 0 && i < UNITS.length - 1) {
    n /= 1024;
    i++;
  }
  return `${fmtNumber(n)} ${UNITS[i]}`;
}

/**
 * A download the way ollama.com writes it, in 1000-based units; a range when the tag has a bigger build ('6.6–9.5 GB').
 * @param {number} size
 * @param {number} [max]
 * @returns {string}
 */
export function fmtDownload(size, max) {
  const top = max ?? size;
  const [div, unit] = top >= 1e9 ? [1e9, 'GB'] : [1e6, 'MB'];
  /** @param {number} n */
  const num = (n) => fmtNumber(n / div, { maximumFractionDigits: n / div >= 100 || unit === 'MB' ? 0 : 1 });
  return max ? `${num(size)}–${num(max)} ${unit}` : `${num(size)} ${unit}`;
}

/**
 * Memory in whole GB, the way it is sold.
 * @param {number} n bytes
 * @returns {string}
 */
export const fmtMemory = (n) => `${fmtNumber(Math.round(n / 1024 ** 3))} GB`;

/**
 * A context window: '128K', '1M'.
 * @param {number} n tokens
 * @returns {string}
 */
export const fmtTokens = (n) => (n >= 1024 * 1024 ? `${fmtNumber(n / 1024 / 1024)}M` : `${fmtNumber(Math.round(n / 1024))}K`);

/** A language in its own words, as a speaker looks for it: 'nl' is "Nederlands". @param {string} code two letters */
export function fmtLanguage(code) {
  const name = new Intl.DisplayNames([code], { type: 'language' }).of(code) ?? code;
  return name.charAt(0).toUpperCase() + name.slice(1);
}
