// Minimal JSON-schema subset validator used for op params (no external dependency).
export type Schema =
  | { type: 'string'; enum?: readonly string[]; minLength?: number; maxLength?: number; optional?: boolean }
  | { type: 'number' | 'integer'; minimum?: number; maximum?: number; optional?: boolean }
  | { type: 'boolean'; optional?: boolean }
  | { type: 'null'; optional?: boolean }
  | { type: 'any'; optional?: boolean }
  | { type: 'array'; items?: Schema; maxItems?: number; optional?: boolean }
  | { type: 'object'; properties?: Record<string, Schema>; additional?: boolean | Schema; optional?: boolean }
  | { anyOf: Schema[]; optional?: boolean };

export function validate(schema: Schema, value: unknown, path = 'params'): string | null {
  if ('anyOf' in schema) {
    for (const s of schema.anyOf) if (validate(s, value, path) === null) return null;
    return `${path}: does not match any allowed shape`;
  }
  switch (schema.type) {
    case 'any':
      return null;
    case 'null':
      return value === null ? null : `${path}: expected null`;
    case 'boolean':
      return typeof value === 'boolean' ? null : `${path}: expected boolean`;
    case 'string': {
      if (typeof value !== 'string') return `${path}: expected string`;
      if (schema.enum && !schema.enum.includes(value)) return `${path}: must be one of ${schema.enum.join(', ')}`;
      if (schema.minLength !== undefined && value.length < schema.minLength) return `${path}: too short`;
      if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path}: too long`;
      return null;
    }
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return `${path}: expected number`;
      if (schema.type === 'integer' && !Number.isInteger(value)) return `${path}: expected integer`;
      if (schema.minimum !== undefined && value < schema.minimum) return `${path}: below minimum`;
      if (schema.maximum !== undefined && value > schema.maximum) return `${path}: above maximum`;
      return null;
    }
    case 'array': {
      if (!Array.isArray(value)) return `${path}: expected array`;
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path}: too many items`;
      if (schema.items)
        for (let i = 0; i < value.length; i++) {
          const e = validate(schema.items, value[i], `${path}[${i}]`);
          if (e) return e;
        }
      return null;
    }
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return `${path}: expected object`;
      const obj = value as Record<string, unknown>;
      const props = schema.properties ?? {};
      for (const [k, s] of Object.entries(props)) {
        if (obj[k] === undefined) {
          if (!s.optional) return `${path}.${k}: required`;
          continue;
        }
        const e = validate(s, obj[k], `${path}.${k}`);
        if (e) return e;
      }
      for (const k of Object.keys(obj)) {
        if (Object.hasOwn(props, k)) continue;
        if (schema.additional === undefined || schema.additional === false) return `${path}.${k}: unknown property`;
        if (schema.additional !== true) {
          const e = validate(schema.additional, obj[k], `${path}.${k}`);
          if (e) return e;
        }
      }
      return null;
    }
  }
}

// helpers for terse handler schemas
export const S = {
  str: (o: Partial<{ enum: readonly string[]; minLength: number; maxLength: number }> = {}): Schema => ({ type: 'string', ...o }),
  optStr: (o: Partial<{ enum: readonly string[]; minLength: number; maxLength: number }> = {}): Schema => ({
    type: 'string',
    ...o,
    optional: true,
  }),
  int: (o: Partial<{ minimum: number; maximum: number }> = {}): Schema => ({ type: 'integer', ...o }),
  optInt: (o: Partial<{ minimum: number; maximum: number }> = {}): Schema => ({ type: 'integer', ...o, optional: true }),
  bool: (): Schema => ({ type: 'boolean' }),
  optBool: (): Schema => ({ type: 'boolean', optional: true }),
  any: (): Schema => ({ type: 'any' }),
  optAny: (): Schema => ({ type: 'any', optional: true }),
  obj: (properties: Record<string, Schema> = {}, additional: boolean | Schema = false): Schema => ({
    type: 'object',
    properties,
    additional,
  }),
  arr: (items?: Schema): Schema => ({ type: 'array', items }),
  /** The same fields, each of them optional: the params of an update op. */
  partial: (fields: Record<string, Schema>): Record<string, Schema> =>
    Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { ...v, optional: true }])),
};
