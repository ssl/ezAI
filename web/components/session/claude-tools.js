// Claude Code only: rewinding files to an earlier message and switching MCP servers.

import { confirmDialog, openMenu } from '../../core/dialogs.js';
import { t } from '../../core/ui.js';
import { errMsg, mcpStatusText } from './util.js';

/**
 * Shows a line in the chat; without a tone it is an error.
 * @typedef {(text: string, tone?: string) => void} Notice
 */

/**
 * `withConversation`: the conversation goes back too, which the question says.
 * @param {{ client: Client, id: string, messageId: string, notice: Notice, withConversation?: boolean }} options
 * @returns {Promise<'done' | 'nothing' | 'stopped'>} `nothing`: no file changed since the message
 */
export async function rewindFiles({ client, id, messageId, notice, withConversation = false }) {
  try {
    const preview = await client.request('sessions.rewind', { id, messageId, dryRun: true });
    if (!preview.canRewind) {
      notice(preview.error || t('session.rewind.none'), 'warning');
      return 'stopped';
    }
    const n = preview.filesChanged?.length ?? 0;
    if (!n) {
      notice(t('session.rewind.nothing'), 'info');
      return 'nothing';
    }
    const sure = await confirmDialog({
      title: t(withConversation ? 'session.undo.both' : 'session.rewind.title'),
      message: t(withConversation ? 'session.rewind.confirmBoth' : 'session.rewind.confirm', {
        n,
        add: preview.insertions ?? 0,
        del: preview.deletions ?? 0,
      }),
      confirmLabel: t('session.rewind.do'),
      danger: true,
    });
    if (!sure) return 'stopped';
    const res = await client.request('sessions.rewind', { id, messageId });
    if (res.canRewind) notice(t('session.rewind.done', { n: res.filesChanged?.length ?? n }), 'info');
    else notice(res.error || t('session.rewind.none'), 'warning');
    return res.canRewind ? 'done' : 'stopped';
  } catch (e) {
    notice(errMsg(e));
    return 'stopped';
  }
}

/** @type {Record<string, string>} */
const MCP_MARK = { connected: '●', disabled: '○' };

/** @param {{ client: Client, id: string, anchor: HTMLElement, notice: Notice }} options */
export async function openMcpMenu({ client, id, anchor, notice }) {
  try {
    const res = await client.request('sessions.mcp', { id });
    if (!res.alive) {
      notice(t('session.mcp.notAlive'), 'info');
      return;
    }
    if (!res.servers.length) {
      notice(t('session.mcp.none'), 'info');
      return;
    }
    openMenu(
      anchor,
      res.servers.map((server) => {
        const off = server.status === 'disabled';
        return {
          label: `${MCP_MARK[server.status] ?? '▲'} ${server.name} · ${mcpStatusText(server.status)}${server.error ? ` (${server.error})` : ''}`,
          onSelect: async () => {
            try {
              await client.request('sessions.mcpToggle', { id, name: server.name, enabled: off });
              notice(t(off ? 'session.mcp.enabled' : 'session.mcp.disabled', { name: server.name }), 'info');
            } catch (e) {
              notice(errMsg(e));
            }
          },
        };
      }),
    );
  } catch (e) {
    notice(errMsg(e));
  }
}
