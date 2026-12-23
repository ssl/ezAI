// What a session view knows. Its parts read it; only ../session.js writes it.
import { kindsFor, usable } from '../../core/accounts-data.js';
import { headlineWindow, pct, relReset, shownWindows, windowLabel } from '../../core/limits.js';
import { expandPrompt, promptsFor, withPrompts } from '../../core/prompts.js';
import { commandList } from './commands.js';

/** @typedef {ReturnType<typeof createSessionData>} SessionData */

/**
 * @param {() => Profile[]} profiles
 * @param {() => SavedPrompt[] | null} [prompts] the saved prompts of every account
 */
export function createSessionData(profiles, prompts = () => []) {
  /** Null until the first load; never null again after that. @type {Session | null} */
  let session = null;
  /** The status before the last change of the session. @type {SessionStatus} */
  let prevStatus = 'idle';
  /** @type {ModelOption[]} */
  let models = [];
  /** @type {ProfileLimits[]} */
  let limits = [];
  /** @type {CommandInfo[]} */
  let customCommands = [];
  /** @type {SessionGoal | null} */
  let goal = null;
  /** @type {import('./header.js').SessionUsage} */
  const usage = { in: 0, out: 0, cost: 0 };

  /** @param {string | null | undefined} pid */
  const profileOf = (pid) => profiles().find((p) => p.id === pid);
  const isClaude = () => session?.kind === 'code' && profileOf(session.profileId)?.type === 'claude';
  /** Chats keep their history in ezAI or Claude Code; code sessions only on Claude Code, which ChatGPT and Google do not run. */
  const canUndo = () => {
    const p = profileOf(session?.profileId);
    if (!session || !p) return false;
    return (
      session.kind === 'chat' || p.type === 'claude' || p.type === 'ollama' || (p.type === 'api' && p.api?.codeProtocol === 'anthropic')
    );
  };
  // an ACP agent (Google) takes no /compact; every other engine compacts on it
  const compacts = () => !!session && profileOf(session.profileId)?.type !== 'google';
  // Ollama does not tell the size of its window, so a chat there only compacts when asked
  const autoCompacts = () => compacts() && profileOf(session?.profileId)?.type !== 'ollama';
  /**
   * Daybreak of a ChatGPT session: null on other accounts; else whether the session's model offers it. A model the list does not
   * name (Codex's default) counts as offering it: the daemon asks for Daybreak only on a model that does.
   */
  const daybreak = () => {
    if (!session || profileOf(session.profileId)?.type !== 'chatgpt') return null;
    const model = models.find((m) => m.id === session?.model);
    return { offered: model ? !!model.daybreak : true };
  };
  const ownWindows = () => limits.find((l) => l.profileId === session?.profileId)?.windows;

  return {
    autoCompacts,
    daybreak,
    get session() {
      return session;
    },
    get prevStatus() {
      return prevStatus;
    },
    get models() {
      return models;
    },
    get goal() {
      return goal;
    },
    /** Tokens and cost counted since the history was loaded. */
    usage,
    /** @param {Session} next */
    setSession(next) {
      prevStatus = session?.status ?? next.status;
      session = next;
    },
    /** @param {ModelOption[]} next */
    setModels(next) {
      models = next;
    },
    /** @param {ProfileLimits[]} next */
    setLimits(next) {
      limits = next;
    },
    /** @param {ProfileLimits} own */
    setLimitsOf({ profileId, windows }) {
      limits = [...limits.filter((l) => l.profileId !== profileId), { profileId, windows }];
    },
    /** @param {CommandInfo[]} next */
    setCustomCommands(next) {
      customCommands = next;
    },
    /** @param {SessionGoal | null | undefined} next */
    setGoal(next) {
      goal = next ?? null;
    },
    /** @param {{ inputTokens?: number | null, outputTokens?: number | null, costUsd?: number | null }} e */
    addUsage(e) {
      usage.in += e.inputTokens ?? 0;
      usage.out += e.outputTokens ?? 0;
      usage.cost += e.costUsd ?? 0;
    },
    resetUsage() {
      usage.in = 0;
      usage.out = 0;
      usage.cost = 0;
    },

    profiles,
    profileOf,
    running: () => session?.status === 'running' || session?.status === 'waiting_approval',
    isClaude,
    canUndo,
    /** @returns {LimitsMap} */
    limitMap: () => new Map(limits.map((l) => [l.profileId, l.windows])),
    ownWindows,
    otherUsable: () => profiles().filter((p) => p.id !== session?.profileId && usable(p)),
    /** The other accounts this session can move to: they run its kind. */
    transferTargets: () => profiles().filter((p) => p.id !== session?.profileId && usable(p) && kindsFor(p)[session?.kind ?? 'code'].ok),
    /** The model option of the session, when the account lists it. */
    currentModel: () => models.find((m) => m.id === session?.model) ?? null,
    commands: () =>
      withPrompts(
        commandList({ claude: isClaude(), compact: compacts(), custom: customCommands }),
        promptsFor(prompts(), session?.profileId),
      ),
    /** What a typed line sends: a saved prompt's /name becomes its text; null when it calls none. */
    expand: (/** @type {string} */ text) => expandPrompt(text, promptsFor(prompts(), session?.profileId)),
    /** Every limit window of the account of this session, one per line. */
    limitTitle() {
      const windows = ownWindows() ?? [];
      if (headlineWindow(windows)?.utilization == null) return '';
      return shownWindows(windows)
        .map((w) => `${windowLabel(w.key)}: ${pct(w.utilization)} (${relReset(w.resetsAt)})`)
        .join('\n');
    },
  };
}
