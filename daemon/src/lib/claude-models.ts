// Claude's models: the list Claude Code offers an account, laid out by the model catalog Anthropic publishes for Claude Code.
import type { ModelOption, ModelSection } from '../../../protocol/index.ts';
import { compareVersions } from '../sessions/claude-runtime.ts';
import { isRecord } from './guards.ts';

export const CLAUDE_CATALOG_URL = 'https://downloads.claude.ai/model-catalog/v1/catalog.json';

/** The bare names Claude Code takes for the newest model of a family. */
export const CLAUDE_MODELS: ModelOption[] = [
  { id: 'opus', label: 'Opus', profileType: 'claude' },
  { id: 'sonnet', label: 'Sonnet', profileType: 'claude' },
  { id: 'haiku', label: 'Haiku', profileType: 'claude' },
  { id: 'fable', label: 'Fable', profileType: 'claude' },
];

/** One row of the catalog: `section` is where Claude Code's picker files it, `minVersion` the oldest Claude Code that runs it. */
export interface CatalogRow {
  id: string;
  name: string;
  section: ModelSection;
  description?: string;
  minVersion?: string;
}

/** What Claude Code lists through the Agent SDK; `resolvedModel` is the full id an alias stands for. */
export interface LiveModel {
  value: string;
  displayName?: string;
  description?: string;
  resolvedModel?: string;
}

/** The catalog as last checked, for when it cannot be fetched. */
export const BUNDLED_CATALOG: CatalogRow[] = [
  { id: 'claude-opus-5-6', name: 'Opus 5.6', section: 'main' },
  { id: 'claude-opus-5-5', name: 'Opus 5.5', section: 'main', minVersion: '2.1.280' },
  { id: 'claude-sonnet-5-6', name: 'Sonnet 5.6', section: 'main' },
  { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', section: 'main' },
  { id: 'claude-fable-5-2', name: 'Fable 5.2', section: 'main', minVersion: '2.1.290' },
  { id: 'claude-haiku-5-5', name: 'Haiku 5.5', section: 'main' },
  { id: 'claude-fable-5-1', name: 'Fable 5.1', section: 'more', minVersion: '2.1.251' },
  { id: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', section: 'more' },
  { id: 'claude-sonnet-5', name: 'Sonnet 5', section: 'more' },
  { id: 'claude-opus-5', name: 'Opus 5', section: 'more' },
  { id: 'claude-fable-5', name: 'Fable 5', section: 'more' },
  { id: 'claude-opus-4-8', name: 'Opus 4.8', section: 'more' },
  { id: 'claude-opus-4-7', name: 'Opus 4.7', section: 'more' },
  { id: 'claude-opus-4-6', name: 'Opus 4.6', section: 'more' },
  { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', section: 'more' },
  { id: 'claude-opus-4-1-20250805', name: 'Opus 4.1', section: 'more' },
];

const ID_RE = /^claude-[a-z0-9-]{1,80}$/;
const SECTIONS: Record<string, ModelSection> = { main: 'main', overflow: 'more' };

/** The Claude Code rows of a catalog document; null when it is not one. Retired and switched-off rows are left out. */
export function parseCatalog(doc: unknown, surface = 'cc'): CatalogRow[] | null {
  if (!isRecord(doc) || !isRecord(doc.surfaces)) return null;
  const s = doc.surfaces[surface];
  const config = isRecord(s) && Array.isArray(s.model_selector_config) ? s.model_selector_config[0] : null;
  if (!isRecord(config) || !Array.isArray(config.models)) return null;
  const rows: CatalogRow[] = [];
  for (const m of config.models) {
    if (!isRecord(m) || typeof m.id !== 'string' || !ID_RE.test(m.id) || typeof m.name !== 'string' || m.disabled === true) continue;
    const section = SECTIONS[String(m.section)];
    if (!section || rows.some((r) => r.id === m.id)) continue;
    rows.push({
      id: m.id,
      name: m.name.slice(0, 100),
      section,
      ...(typeof m.description === 'string' && m.description ? { description: m.description.slice(0, 300) } : {}),
      ...(typeof m.min_claude_code_version === 'string' && /^\d+\.\d+\.\d+$/.test(m.min_claude_code_version)
        ? { minVersion: m.min_claude_code_version }
        : {}),
    });
  }
  return rows.length ? rows : null;
}

const MAX_BYTES = 2_000_000;

export async function fetchCatalog(url: string, signal?: AbortSignal): Promise<CatalogRow[]> {
  const deadline = AbortSignal.timeout(10_000);
  const res = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
  if (!res.ok) throw new Error(`model catalog: HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new Error('model catalog: too large');
  const rows = parseCatalog(JSON.parse(text));
  if (!rows) throw new Error('model catalog: no Claude Code models in it');
  return rows;
}

/** 'claude-opus-4-8' -> 'Opus 4.8' */
export function catalogLabel(id: string): string {
  const [family = '', ...ver] = id.replace(/^claude-/, '').split('-');
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${ver.filter((v) => !/^\d{8}$/.test(v)).join('.')}`.trim();
}

const familyOf = (id: string) => /^claude-([a-z]+)-/.exec(id)?.[1] ?? id;

/** Claude Code describes a model as 'Opus 5.5 · For complex work': the name before the dot, what it is for after it. */
function splitDescription(d: string | undefined): { name?: string; text?: string } {
  if (!d) return {};
  const [head = '', ...rest] = d.split(' · ');
  return rest.length ? { name: head.trim(), text: rest.join(' · ').trim() } : { text: d };
}

/**
 * The picker's list: the catalog rows this Claude Code can run, in its order, then what Claude Code lists that the catalog
 * does not; the main section before the rest. An alias ('opus') is folded into the model it stands for; Claude Code's own
 * 'default' is left out, so the picker always names the model that runs.
 */
export function mergeModels(live: LiveModel[], catalog: CatalogRow[], version?: string | null): ModelOption[] {
  const rows = catalog.filter((r) => !version || !r.minVersion || compareVersions(version, r.minVersion) >= 0);
  const out: ModelOption[] = rows.map((r) => ({
    id: r.id,
    label: r.name,
    profileType: 'claude',
    section: r.section,
    ...(r.description ? { description: r.description } : {}),
  }));
  for (const m of live) {
    if (m.value === 'default') continue;
    const { name, text } = splitDescription(m.description);
    const id = ID_RE.test(m.value) ? m.value : m.resolvedModel && ID_RE.test(m.resolvedModel) ? m.resolvedModel : null;
    const known = out.find((o) => o.id === (id ?? m.value));
    if (known) {
      if (!known.description && text) known.description = text;
      continue;
    }
    if (!id && out.some((o) => familyOf(o.id) === m.value)) continue;
    out.push({
      id: id ?? m.value,
      label: id ? (name ?? (m.value === id ? m.displayName : undefined) ?? catalogLabel(id)) : m.displayName || m.value,
      profileType: 'claude',
      section: 'main',
      ...(text ? { description: text } : {}),
    });
  }
  // the model Claude Code recommends for this account leads, so a new session starts where Claude Code would
  const recommended = live.find((m) => m.value === 'default')?.resolvedModel;
  const main = out.filter((m) => m.section === 'main');
  const lead = main.findIndex((m) => m.id === recommended);
  if (lead > 0) main.unshift(...main.splice(lead, 1));
  return [...main, ...out.filter((m) => m.section !== 'main')];
}
