import { PROVIDER_NAMES } from '../../core/accounts-data.js';
import { h, t } from '../../core/ui.js';
import { toolPreview } from './toolcall.js';

/**
 * @param {Profile | null | undefined} profile unknown once the account was removed
 * @returns {string}
 */
export const assistantName = (profile) => (profile ? PROVIDER_NAMES[profile.type] : null) ?? t('session.export.assistant');

/**
 * @param {SessionMessage} message
 * @param {string} assistant
 */
function speaker({ role, from }, assistant) {
  if (role === 'user') return from ? t('session.from', { title: from.title }) : t('session.export.you');
  return role === 'assistant' ? assistant : t('session.export.note');
}

/**
 * Markdown inline code that may itself hold backticks: the fence is one longer than the longest run inside.
 * @param {string} text
 * @returns {string}
 */
export function codeSpan(text) {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * Text as is; images and tool calls as one line each.
 * @param {string} title
 * @param {SessionMessage[]} messages
 * @param {string} assistant
 * @returns {string}
 */
export function chatMarkdown(title, messages, assistant) {
  const lines = [`# ${title}`, ''];
  for (const message of messages) {
    lines.push(`## ${speaker(message, assistant)}`, '');
    for (const part of message.parts) {
      if (part.type === 'text') lines.push(part.text, '');
      else if (part.type === 'image') lines.push(`[${t('session.image')}]`, '');
      else if (part.type === 'file') lines.push(`[${part.name}]`, '');
      else if (part.type === 'tool_use')
        lines.push(`> **${part.name}** ${codeSpan(toolPreview(part.name, part.input).split('\n')[0] ?? '')}`, '');
    }
  }
  return lines.join('\n');
}

/**
 * @param {string | null | undefined} title
 * @returns {string}
 */
export const exportName = (title) =>
  `${
    (title || 'chat')
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'chat'
  }.md`;

/**
 * Rejects when the daemon refuses.
 * @param {Client} client
 * @param {Session} session
 * @param {Profile[]} profiles
 * @returns {Promise<void>}
 */
export async function exportChat(client, session, profiles) {
  // every message, without the streaming text sessions.get would send to the open view a second time
  const { messages } = await client.request('sessions.messages', { id: session.id });
  const assistant = assistantName(profiles.find((p) => p.id === session.profileId));
  const url = URL.createObjectURL(new Blob([chatMarkdown(session.title, messages, assistant)], { type: 'text/markdown' }));
  const link = h('a', { href: url, download: exportName(session.title) });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
