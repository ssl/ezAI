// Whether a profile and model can run a session kind, as an error a client can act on (`details.reason`).
import type { Effort, KindAvailability, SessionKind, UnavailableReason } from '../../../../protocol/index.ts';
import { ProtoErr } from '../../core/app.ts';
import type { ProfileConfig } from '../../core/config.ts';
import { PROVIDERS } from '../../lib/providers.ts';
import type { ProfilesService } from '../profiles.ts';

function reasonText(p: ProfileConfig, kind: SessionKind, model: string, reason: UnavailableReason | undefined): string {
  switch (reason) {
    case 'no_tools':
      return `${model} cannot use tools, so it has no code sessions`;
    case 'context_small':
      return `the context window of ${model} is too small for code sessions`;
    case 'no_chat_client':
      return `${PROVIDERS[p.type].name} accounts have no chat sessions`;
    case 'no_code_client':
      return `code sessions are not available for ${p.label}: no agent can talk to this provider`;
    default:
      return `${kind} sessions are not available for ${p.label}`;
  }
}

/** Per model where the provider tells per model; otherwise the engine takes no images at all. */
export function imagesRefused(p: ProfileConfig, kind: SessionKind, model: string): ProtoErr {
  const perModel = p.type === 'api' || p.type === 'ollama';
  return new ProtoErr(
    'bad_request',
    perModel ? `${model} cannot take images in ${kind} sessions` : `${PROVIDERS[p.type].name} sessions cannot take images`,
  );
}

/** The model a new session of `kind` gets when none is picked; throws when the account has none. */
export function modelFor(profiles: ProfilesService, profileId: string, kind: SessionKind, model: string | undefined): string {
  const m = model ?? profiles.defaultModel(profileId, kind);
  if (!m) throw new ProtoErr('bad_request', 'pick a model');
  return m;
}

/** Throws bad_request with `details: { reason }` when the kind is not available. */
export async function requireKind(
  profiles: ProfilesService,
  profileId: string,
  kind: SessionKind,
  model: string,
): Promise<KindAvailability> {
  const av = await profiles.availability(profileId, kind, model);
  if (!av.ok) {
    const reason = av.reason ?? (kind === 'chat' ? 'no_chat_client' : 'no_code_client');
    throw new ProtoErr('bad_request', reasonText(profiles.get(profileId), kind, model, reason), { reason });
  }
  return av;
}

/** Other providers' endpoints refuse Claude Code's and Codex's effort parameter. */
export function effortFor(p: ProfileConfig, effort: Effort): Effort {
  return p.type === 'api' && p.preset !== 'anthropic' && p.preset !== 'openai' ? 'default' : effort;
}

/** Routines, agents and tasks run code sessions: their account and model must be able to. */
export async function requireCode(profiles: ProfilesService, profileId: string, model: string | null | undefined): Promise<void> {
  await requireKind(profiles, profileId, 'code', modelFor(profiles, profileId, 'code', model || undefined));
}
