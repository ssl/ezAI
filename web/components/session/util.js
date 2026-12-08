import { errText } from '../../core/errors.js';
import { t } from '../../core/ui.js';

/**
 * @param {unknown} e
 * @returns {string}
 */
export const errMsg = (e) => errText(e, t('session.error.generic'));

/**
 * The state of an MCP server in the language of the page; a state without a translation shows as the daemon sent it.
 * @param {string} status
 * @returns {string}
 */
export function mcpStatusText(status) {
  const key = `session.mcp.status.${status}`;
  const text = t(key);
  return text === key ? status : text;
}
