import type { Schema } from '../../../../protocol/schema.ts';
import { S } from '../../../../protocol/schema.ts';
import { ProtoErr } from '../../core/app.ts';
import { UPLOAD_LIMITS } from './uploads.ts';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export const IMAGES_SCHEMA = (): Schema =>
  ({
    ...S.arr(S.obj({ mediaType: S.str({ enum: IMAGE_TYPES }), data: S.str({ minLength: 1, maxLength: 7_000_000 }) })),
    maxItems: 8,
    optional: true,
  }) as Schema;

export const ATTACHMENTS_SCHEMA = (): Schema =>
  ({ ...S.arr(S.str({ minLength: 1, maxLength: 64 })), maxItems: UPLOAD_LIMITS.files, optional: true }) as Schema;

export const pid = S.str({ minLength: 1, maxLength: 64 });

export const idProps: Record<string, Schema> = {
  id: S.optStr({ minLength: 1, maxLength: 64 }),
};
export type IdP = { id?: string };
export function refId(p: IdP): string {
  if (!p.id) throw new ProtoErr('bad_request', 'session id required (param "id")');
  return p.id;
}
