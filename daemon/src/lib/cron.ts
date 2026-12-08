// 5-field cron in local time. Like Vixie cron, a day matches if either day-of-month or day-of-week matches when both are restricted.

interface Field {
  name: string;
  min: number;
  max: number;
  names?: string[];
  nameBase?: number;
}

const FIELDS = {
  minute: { name: 'minute', min: 0, max: 59 },
  hour: { name: 'hour', min: 0, max: 23 },
  dayOfMonth: { name: 'day-of-month', min: 1, max: 31 },
  month: {
    name: 'month',
    min: 1,
    max: 12,
    names: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'],
    nameBase: 1,
  },
  dayOfWeek: { name: 'day-of-week', min: 0, max: 7, names: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], nameBase: 0 },
} satisfies Record<string, Field>;

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  doms: Set<number>;
  months: Set<number>;
  dows: Set<number>;
  domStar: boolean;
  dowStar: boolean;
}

class CronError extends Error {}

function num(f: Field, tok: string): number {
  if (/^\d+$/.test(tok)) return Number(tok);
  const i = f.names?.indexOf(tok.toLowerCase()) ?? -1;
  if (i >= 0) return i + (f.nameBase ?? 0);
  throw new CronError(`${f.name}: invalid value "${tok}"`);
}

function parseField(f: Field, src: string): Set<number> {
  const out = new Set<number>();
  if (!src) throw new CronError(`${f.name}: empty`);
  for (const item of src.split(',')) {
    if (!item) throw new CronError(`${f.name}: empty list item`);
    const [range = '', stepStr, extra] = item.split('/');
    if (extra !== undefined) throw new CronError(`${f.name}: invalid step in "${item}"`);
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr) || Number(stepStr) < 1) throw new CronError(`${f.name}: invalid step "${stepStr}"`);
      step = Number(stepStr);
    }
    let lo: number, hi: number;
    if (range === '*') {
      lo = f.min;
      hi = f.name === 'day-of-week' ? 6 : f.max;
    } else if (range.includes('-')) {
      const [from, to, more] = range.split('-');
      if (from === undefined || to === undefined || more !== undefined) throw new CronError(`${f.name}: invalid range "${range}"`);
      lo = num(f, from);
      hi = num(f, to);
      if (lo > hi) throw new CronError(`${f.name}: range "${range}" is reversed`);
    } else {
      lo = num(f, range);
      hi = stepStr !== undefined ? (f.name === 'day-of-week' ? 6 : f.max) : lo;
    }
    if (lo < f.min || hi > f.max) throw new CronError(`${f.name}: value out of range ${f.min}-${f.max}`);
    for (let v = lo; v <= hi; v += step) out.add(f.name === 'day-of-week' && v === 7 ? 0 : v);
  }
  return out;
}

export function parse(expr: string): ParsedCron {
  if (typeof expr !== 'string') throw new CronError('cron expression must be a string');
  const [mi, ho, dom, mo, dow, more] = expr.trim().split(/\s+/);
  if (mi === undefined || ho === undefined || dom === undefined || mo === undefined || dow === undefined || more !== undefined)
    throw new CronError('cron needs exactly 5 fields (minute hour day-of-month month day-of-week)');
  return {
    minutes: parseField(FIELDS.minute, mi),
    hours: parseField(FIELDS.hour, ho),
    doms: parseField(FIELDS.dayOfMonth, dom),
    months: parseField(FIELDS.month, mo),
    dows: parseField(FIELDS.dayOfWeek, dow),
    domStar: dom.startsWith('*'),
    dowStar: dow.startsWith('*'),
  };
}

/** Returns an error message, or null when the expression is valid. */
export function validate(expr: string): string | null {
  try {
    parse(expr);
    return null;
  } catch (e) {
    if (e instanceof CronError) return e.message;
    throw e;
  }
}

function dayMatches(c: ParsedCron, d: Date): boolean {
  const domOk = c.doms.has(d.getDate()),
    dowOk = c.dows.has(d.getDay());
  if (c.domStar && c.dowStar) return true;
  if (c.domStar) return dowOk;
  if (c.dowStar) return domOk;
  return domOk || dowOk;
}

/** Next fire time strictly after `from` (local time, minute resolution), or null if none within ~9 years. */
export function nextRun(expr: string, from: Date = new Date()): Date | null {
  const c = parse(expr);
  const d = new Date(from.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = d.getFullYear() + 9;
  while (d.getFullYear() <= limit) {
    if (!c.months.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(c, d)) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!c.hours.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!c.minutes.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }
    return d;
  }
  return null;
}
