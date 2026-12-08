// Mirrors protocol/index.ts in the order the app offers the values; test/web/constants.test.js checks the two agree.

/** @type {PermissionMode[]} */
export const MODES = ['ask', 'accept-edits', 'plan', 'bypass'];
/** @type {Effort[]} */
export const EFFORTS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];

/** The first mode is what a new routine or agent starts with. */
/** @type {PermissionMode[]} */
export const ROUTINE_MODES = ['plan', 'ask', 'accept-edits', 'bypass'];
/** @type {PermissionMode[]} */
export const AGENT_MODES = ['accept-edits', 'plan', 'ask', 'bypass'];

/** Smallest context window (tokens) a model needs for code sessions. */
export const MIN_CODE_CONTEXT = 32_768;
