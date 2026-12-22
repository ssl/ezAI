import { absReset, isFableWindow, pct, relReset, shownWindows, windowLabel, windowsFor } from './limits.js';
import { h, t } from './ui.js';

/** @type {Record<ProfileType, string>} */
export const PROVIDER_NAMES = { claude: 'Claude', chatgpt: 'ChatGPT', google: 'Google', ollama: 'Ollama', api: 'API' };
/** @param {Profile} p */
export const usable = (p) => p.type === 'ollama' || p.hasSecret;
/**
 * Accounts with subscription windows; local models and API keys have none.
 * @param {Pick<Profile, 'type'>} p
 */
export const metered = (p) => p.type !== 'ollama' && p.type !== 'api';

/**
 * What each session kind can do on an account, for one model when given. A daemon without `kinds` had chat on Ollama only.
 * @param {Pick<Profile, 'type' | 'images'> & { kinds?: Profile['kinds'] } | null | undefined} profile
 * @param {Pick<ModelOption, 'kinds'> | null} [model]
 * @returns {Record<SessionKind, KindAvailability>}
 */
export function kindsFor(profile, model = null) {
  if (model?.kinds) return model.kinds;
  if (profile?.kinds) return profile.kinds;
  const images = profile?.images !== false;
  const chat = profile?.type === 'ollama';
  return {
    chat: chat ? { ok: true, images } : { ok: false, reason: 'no_chat_client', images: false },
    code: { ok: true, images },
  };
}
/**
 * An account that is not loaded yet counts as one that takes images.
 * @param {Pick<Profile, 'type' | 'images'> & { kinds?: Profile['kinds'] } | null | undefined} profile
 * @param {Pick<ModelOption, 'kinds'> | null} [model]
 * @param {SessionKind} [kind] without it: either kind
 */
export function takesImages(profile, model = null, kind) {
  if (!profile) return true;
  if (!profile.kinds && !model?.kinds) return profile.images !== false;
  const k = kindsFor(profile, model);
  return kind ? k[kind].images : k.chat.images || k.code.images;
}

/**
 * The engine of code sessions; mirrors engineOf in daemon/src/lib/providers.ts.
 * @param {Profile} p
 * @returns {'claude-code' | 'codex' | 'acp'}
 */
export const engineOf = (p) =>
  p.type === 'chatgpt'
    ? 'codex'
    : p.type === 'google'
      ? 'acp'
      : p.type === 'api' && p.api?.codeProtocol === 'openai'
        ? 'codex'
        : 'claude-code';
/**
 * Two accounts on one Claude Code backend: any two that are not API accounts, or API accounts at the same address.
 * @param {Profile} a
 * @param {Profile} b
 */
export function sameBackend(a, b) {
  if (a.type !== 'api' && b.type !== 'api') return true;
  return a.type === 'api' && b.type === 'api' && !!a.api && a.api.codeBaseUrl === b.api?.codeBaseUrl;
}
/**
 * Whether a transfer keeps the conversation itself; otherwise its history travels as text. Mirrors the daemon's rule.
 * @param {Profile | null | undefined} from
 * @param {Profile | null | undefined} to
 * @param {SessionKind} kind
 */
export function keepsConversation(from, to, kind) {
  if (!from || !to) return false;
  if (kind === 'chat') return from.type === 'claude' && to.type === 'claude';
  return engineOf(from) === 'claude-code' && engineOf(to) === 'claude-code' && sameBackend(from, to);
}
/**
 * The API accounts whose provider takes the effort setting; the others break on it.
 * @param {Profile | null | undefined} p
 */
export const hasEffort = (p) => p?.type !== 'google' && (p?.type !== 'api' || p.api?.preset === 'anthropic' || p.api?.preset === 'openai');

/** @type {{ list: ApiPreset[] | null, ready: Promise<ApiPreset[]> } | null} the table is fixed for as long as the daemon runs */
let presets = null;
/**
 * The API providers an account can be added for; `list` is null until they have arrived.
 * @param {Client} client
 */
export function loadApiPresets(client) {
  if (presets) return presets;
  const entry = /** @type {{ list: ApiPreset[] | null, ready: Promise<ApiPreset[]> }} */ ({ list: null, ready: Promise.resolve([]) });
  entry.ready = client.request('profiles.apiPresets').then(
    (list) => {
      entry.list = list;
      return list;
    },
    (e) => {
      presets = null; // ask again next time
      throw e;
    },
  );
  presets = entry;
  return entry;
}

/**
 * A window whose reset time has passed is empty again.
 * @param {LimitWindow} w
 * @param {number} now
 */
const used = (w, now) => (w.resetsAt && new Date(w.resetsAt).getTime() <= now ? 0 : w.utilization);

/**
 * Share of the fullest window still free (0..1), or null when nothing has been measured. Fable's own window counts only
 * for a Fable `model`.
 * @param {LimitWindow[] | null | undefined} windows
 * @param {number} [now]
 * @param {string | null} [model]
 * @returns {number | null}
 */
export function headroom(windows, now = Date.now(), model = null) {
  const values = windowsFor(windows, model)
    .map((w) => used(w, now))
    .filter((v) => typeof v === 'number');
  return values.length ? Math.max(0, 1 - Math.max(...values)) : null;
}

/**
 * The usable account with the most room for `model`; null when fewer than two can be compared.
 * @param {Profile[]} profiles
 * @param {LimitsMap} limits
 * @param {string | null} [exclude] account id to leave out; then one other is enough
 * @param {string | null} [model]
 * @returns {Profile | null}
 */
export function roomiest(profiles, limits, exclude = null, model = null) {
  const measured = profiles
    .filter((p) => p.id !== exclude && usable(p))
    .map((p) => ({ p, room: headroom(limits.get(p.id), undefined, model) }))
    .filter((x) => x.room != null);
  if (measured.length < (exclude ? 1 : 2)) return null;
  return measured.sort((a, b) => (b.room ?? 0) - (a.room ?? 0))[0]?.p ?? null;
}

/**
 * `onChange` fires after the first load and on every update.
 * @param {Client} client
 * @param {(limits: LimitsMap) => void} onChange
 * @returns {LimitsWatch}
 */
export function watchLimits(client, onChange) {
  /** @type {LimitsMap} */
  const limits = new Map();
  let alive = true;
  const load = () =>
    client
      .request('profiles.limits')
      .then((list) => {
        if (!alive) return;
        for (const l of list) limits.set(l.profileId, l.windows);
        onChange(limits);
      })
      .catch(() => {});
  const offs = [
    client.on('profile.limits', (e) => {
      limits.set(e.profileId, e.windows);
      if (alive) onChange(limits);
    }),
    client.on('reconnected', load),
  ];
  load();
  return {
    limits,
    dispose: () => {
      alive = false;
      for (const off of offs) off?.();
    },
  };
}

/**
 * Meters per subscription window, or one line saying why there are none.
 * @param {Profile} profile
 * @param {LimitWindow[] | null | undefined} windows
 */
export function windowsView(profile, windows) {
  if (profile.type === 'ollama') return h('p', { 'data-part': 'window-note' }, t('accounts.noLimit'));
  if (profile.type === 'api')
    return h(
      'p',
      { 'data-part': 'window-note' },
      t(!usable(profile) ? 'accounts.noKey' : profile.api?.local ? 'accounts.noLimit' : 'accounts.noLimitApi'),
    );
  if (!usable(profile)) return h('p', { 'data-part': 'window-note' }, t('accounts.signedOut'));
  const now = Date.now();
  const measured = shownWindows(windows).filter((w) => typeof w.utilization === 'number');
  const shown = [...measured.filter((w) => !isFableWindow(w)).slice(0, 3), ...measured.filter(isFableWindow)];
  if (!shown.length)
    return h('p', { 'data-part': 'window-note' }, t(profile.type === 'google' ? 'accounts.notReported' : 'accounts.notMeasured'));
  return h(
    'div',
    { 'data-part': 'windows' },
    shown.map((w) => {
      const u = used(w, now) ?? 0;
      return h(
        'div',
        {
          'data-part': 'window',
          'data-window': w.key,
          title: w.resetsAt ? `${relReset(w.resetsAt)} (${absReset(w.resetsAt)})` : relReset(w.resetsAt),
        },
        h('span', { 'data-part': 'window-head' }, h('span', {}, windowLabel(w.key)), h('b', {}, pct(u))),
        h(
          'span',
          {
            class: 'ez-meter',
            'data-level': u > 0.9 ? 'high' : u > 0.7 ? 'mid' : 'low',
            role: 'meter',
            'aria-label': windowLabel(w.key),
            'aria-valuemin': '0',
            'aria-valuemax': '100',
            'aria-valuenow': String(Math.round(u * 100)),
          },
          h('i', { style: { width: `${Math.min(100, u * 100)}%` } }),
        ),
        h('span', { 'data-part': 'window-reset' }, relReset(w.resetsAt)),
      );
    }),
  );
}
