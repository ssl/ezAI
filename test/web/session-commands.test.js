import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { BUILTINS, commandList, commandName } from '../../web/components/session/commands.js';
import { command, loadTranslations } from './helpers.js';

before(() => loadTranslations('en'));

/** @param {{ name: string }[]} list */
const names = (list) => list.map((c) => c.name);

test('a session without Claude Code offers the commands of the app, but not /mcp', () => {
  const list = commandList({ claude: false, custom: [command({ name: 'deploy', kind: 'command' })] });
  assert.deepEqual(
    names(list),
    BUILTINS.filter((n) => n !== 'mcp'),
  );
  assert.ok(
    list.every((c) => c.description && !c.description.startsWith('session.')),
    'every command has a translated description',
  );
});

test('a Claude Code session adds its own commands and those of the project, sorted', () => {
  const list = commandList({
    claude: true,
    compact: true,
    custom: [command({ name: 'deploy', description: 'Ship it', kind: 'command' }), command({ name: 'review', kind: 'skill' })],
  });
  assert.deepEqual(
    names(list),
    [...names(list)].sort((a, b) => a.localeCompare(b)),
  );
  for (const name of ['mcp', 'compact', 'goal', 'deploy', 'review']) assert.ok(names(list).includes(name), name);
  assert.equal(list.find((c) => c.name === 'deploy')?.description, 'Ship it');
  assert.equal(list.find((c) => c.name === 'review')?.description, 'Skill');
});

test('/compact is offered by every engine that compacts, without the other commands of Claude Code', () => {
  const codex = names(commandList({ claude: false, compact: true }));
  assert.ok(codex.includes('compact'));
  for (const name of ['context', 'init', 'goal', 'mcp']) assert.ok(!codex.includes(name), name);
  assert.ok(!names(commandList({ claude: false, compact: false })).includes('compact'), 'an ACP agent has no /compact');
});

test('a project command cannot replace a command of the app, and doubles are dropped', () => {
  const list = commandList({
    claude: true,
    custom: [
      command({ name: 'clear', description: 'mine', kind: 'command' }),
      command({ name: 'x', kind: 'command' }),
      command({ name: 'x', kind: 'skill' }),
    ],
  });
  assert.equal(names(list).filter((n) => n === 'clear').length, 1);
  const clear = list.find((c) => c.name === 'clear');
  assert.ok(clear);
  assert.notEqual(clear.description, 'mine');
  assert.equal(names(list).filter((n) => n === 'x').length, 1);
});

test('commandName takes the word after the slash', () => {
  assert.equal(commandName('/model'), 'model');
  assert.equal(commandName('/model opus now'), 'model');
  assert.equal(commandName('/'), '');
});
