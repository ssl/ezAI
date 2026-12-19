import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { assistantName, chatMarkdown, codeSpan, exportName } from '../../web/components/session/export.js';
import { loadTranslations, message, profile, textPart } from './helpers.js';

before(() => loadTranslations('en'));

test('chatMarkdown writes a heading per message and one line per image or tool call', () => {
  const md = chatMarkdown(
    'My chat',
    [
      message({ role: 'user', parts: [textPart('Hello'), { type: 'image', mediaType: 'image/png', data: '' }] }),
      message({
        role: 'assistant',
        parts: [
          { type: 'tool_use', toolUseId: 't1', name: 'Bash', input: { command: 'ls -la\necho second line' } },
          textPart('Done.'),
          { type: 'tool_result', toolUseId: 't1', content: 'ignored' },
        ],
      }),
      message({ role: 'system', parts: [textPart('Model changed')] }),
    ],
    'ChatGPT',
  );
  const lines = md.split('\n');
  assert.equal(lines[0], '# My chat');
  assert.equal(lines.filter((l) => l.startsWith('## ')).length, 3);
  assert.ok(lines.includes('## ChatGPT') && !md.includes('Claude'), 'the assistant goes by the name it is given');
  assert.ok(lines.includes('Hello') && lines.includes('Done.') && lines.includes('Model changed'));
  assert.ok(lines.includes('> **Bash** `ls -la`'), 'only the first line of a tool call');
  assert.ok(!md.includes('ignored'), 'tool results stay out');
  assert.equal(lines.filter((l) => /^\[.+\]$/.test(l)).length, 1, 'an image is one placeholder line');
});

test('chatMarkdown names the session a message came from', () => {
  const md = chatMarkdown('Mine', [message({ role: 'user', parts: [textPart('ping')], from: { sid: 's1', title: 'Other' } })], 'Claude');
  assert.ok(md.split('\n').includes('## From Other'));
});

test('exportName makes a safe file name of the title', () => {
  assert.equal(exportName('Fix: the login/logout bug!'), 'Fix-the-login-logout-bug.md');
  assert.equal(exportName('Één café'), 'Één-café.md');
  assert.equal(exportName(''), 'chat.md');
  assert.equal(exportName('///'), 'chat.md');
  assert.equal(exportName('a'.repeat(200)), `${'a'.repeat(60)}.md`);
});

test('assistantName is the provider of the account, or a neutral word when the account is gone', () => {
  assert.equal(assistantName(profile({ type: 'claude' })), 'Claude');
  assert.equal(assistantName(profile({ type: 'chatgpt' })), 'ChatGPT');
  assert.equal(assistantName(profile({ type: 'ollama' })), 'Ollama');
  assert.equal(assistantName(undefined), 'Assistant');
});

test('a tool call with backticks in it stays one code span', () => {
  assert.equal(codeSpan('ls'), '`ls`');
  assert.equal(codeSpan('echo `date`'), '`` echo `date` ``');
  assert.equal(codeSpan('`x`'), '`` `x` ``');
  assert.equal(codeSpan('a ``b`` c'), '```a ``b`` c```');
  const md = chatMarkdown(
    'T',
    [message({ role: 'assistant', parts: [{ type: 'tool_use', toolUseId: 't1', name: 'Bash', input: { command: 'echo `date`' } }] })],
    'Claude',
  );
  assert.ok(md.includes('> **Bash** `` echo `date` ``'), md);
});
