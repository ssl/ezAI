/** True for any non-null object (arrays included): safe to read properties from, each of them still `unknown`. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** The value when it is a string, else undefined: for fields of data that came from outside. */
export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
/** The value when it is a finite number, else undefined. */
export const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
