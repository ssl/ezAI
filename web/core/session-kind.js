// Chat or code for a new session: what the account and model allow, and why the other one is off.
import { kindsFor, PROVIDER_NAMES } from './accounts-data.js';
import { MIN_CODE_CONTEXT } from './constants.js';
import { fmtNumber } from './format.js';
import { t } from './ui.js';

/** @type {SessionKind[]} */
export const KINDS = ['chat', 'code'];

/**
 * @param {UnavailableReason | undefined} reason
 * @param {Pick<Profile, 'type'> | null | undefined} profile
 * @param {Pick<ModelOption, 'contextWindow'> | null} [model]
 */
export function reasonText(reason, profile, model = null) {
  if (!reason) return '';
  return t(`newSession.unavailable.${reason}`, {
    provider: (profile ? PROVIDER_NAMES[profile.type] : null) ?? '',
    window: fmtNumber(model?.contextWindow),
    need: fmtNumber(MIN_CODE_CONTEXT),
  });
}

/**
 * The kind to use: `wanted` when it is available, else the other one. `note` says why a kind is off ('' when both are on).
 * @param {(Pick<Profile, 'type' | 'images'> & { kinds?: Profile['kinds'] }) | null | undefined} profile
 * @param {ModelOption | null | undefined} model
 * @param {SessionKind} wanted
 * @returns {{ kind: SessionKind, note: string }}
 */
export function pickKind(profile, model, wanted) {
  const k = kindsFor(profile, model ?? null);
  const other = wanted === 'chat' ? 'code' : 'chat';
  const kind = k[wanted].ok || !k[other].ok ? wanted : other;
  const off = KINDS.find((x) => !k[x].ok);
  return { kind, note: off ? reasonText(k[off].reason, profile, model) : '' };
}

/**
 * The kind a new session on this account starts with: the one used there last, else code when it can.
 * @param {(Pick<Profile, 'type' | 'images'> & { kinds?: Profile['kinds'] }) | null | undefined} profile
 * @param {SessionKind | undefined} last
 * @returns {SessionKind}
 */
export const startKind = (profile, last) => last ?? (kindsFor(profile).code.ok ? 'code' : 'chat');
