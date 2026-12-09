// Claude's models: the short names Claude Code takes, and the catalogue of full ids next to what Claude Code lists itself.
import type { ModelOption } from '../../../protocol/index.ts';

export const CLAUDE_MODELS: ModelOption[] = [
  { id: 'opus', label: 'Opus (latest)', profileType: 'claude' },
  { id: 'sonnet', label: 'Sonnet (latest)', profileType: 'claude' },
  { id: 'haiku', label: 'Haiku (latest)', profileType: 'claude' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2', profileType: 'claude' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', profileType: 'claude' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', profileType: 'claude' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', profileType: 'claude' },
];

const CATALOG_IDS = [
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-fable-5',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-opus-4-5',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-haiku-5-5',
  'claude-haiku-4-5',
];
/** 'claude-opus-4-8' -> 'Opus 4.8' */
export function catalogLabel(id: string): string {
  const [family = '', ...ver] = id.replace(/^claude-/, '').split('-');
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${ver.join('.')}`;
}
const GROUP_LIVE = 'Claude Code';
const GROUP_ALL = 'All models';
export const MODEL_CATALOG: ModelOption[] = CATALOG_IDS.map((id) => ({
  id,
  label: catalogLabel(id),
  profileType: 'claude',
  group: GROUP_ALL,
}));

/** Catalogue entries already in the live list are kept in the catalogue group too. */
export function mergeModels(live: Array<{ value: string; displayName?: string; description?: string }>): ModelOption[] {
  // no vague "Default" entry: the picker always names the model that actually runs
  const liveOpts: ModelOption[] = live
    .filter((m) => m.value !== 'default')
    .map((m) => ({
      id: m.value,
      label: m.displayName || m.value,
      profileType: 'claude',
      group: GROUP_LIVE,
      ...(m.description ? { description: m.description } : {}),
    }));
  return [...liveOpts, ...MODEL_CATALOG];
}
