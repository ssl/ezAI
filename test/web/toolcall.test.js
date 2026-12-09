import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { fake, fakeDom, loadTranslations } from './helpers.js';

fakeDom();
const { askQuestions, createApprovalCard, createToolCard, lastingLabel, todoItems } = await import(
  '../../web/components/session/toolcall.js'
);
before(() => loadTranslations('en'));

test('todoItems reads the tasks of TodoWrite and drops fields of the wrong type', () => {
  assert.deepEqual(todoItems({ todos: [] }), []);
  assert.deepEqual(
    todoItems({
      todos: [
        { content: 'Write', status: 'in_progress', activeForm: 'Writing' },
        { content: 7, status: null },
      ],
    }),
    [
      { content: 'Write', status: 'in_progress', activeForm: 'Writing' },
      { content: undefined, status: undefined, activeForm: undefined },
    ],
  );
});

test('todoItems: input that is not a list of tasks is no task list', () => {
  for (const input of [
    null,
    'todos',
    {},
    { todos: 'x' },
    { todos: { 0: {} } },
    { todos: [null] },
    { todos: [{ content: 'a' }, 'b'] },
    { todos: [[]] },
  ])
    assert.equal(todoItems(input), null, JSON.stringify(input));
});

test('askQuestions reads the questions of AskUserQuestion', () => {
  assert.deepEqual(
    askQuestions({
      questions: [
        { question: 'Which?', header: 'Pick', multiSelect: true, options: [{ label: 'A', description: 'first' }, { label: 'B' }] },
      ],
    }),
    [
      {
        question: 'Which?',
        header: 'Pick',
        multiSelect: true,
        options: [
          { label: 'A', description: 'first' },
          { label: 'B', description: undefined },
        ],
      },
    ],
  );
  assert.deepEqual(askQuestions({ questions: [{ question: 'Free text?' }] }), [
    { question: 'Free text?', header: undefined, multiSelect: false, options: [] },
  ]);
});

test('askQuestions: input that is not a list of questions is none', () => {
  for (const input of [
    null,
    {},
    { questions: 'x' },
    { questions: [null] },
    { questions: ['Which?'] },
    { questions: [{ header: 'no question' }] },
    { questions: [{ question: 'Which?', options: [null] }] },
    { questions: [{ question: 'Which?', options: ['A'] }] },
    { questions: [{ question: 'Which?', options: [{ description: 'no label' }] }] },
  ])
    assert.equal(askQuestions(input), null, JSON.stringify(input));
});

test('a TodoWrite call shows its task list; a malformed one shows as any other tool call instead of throwing', () => {
  const good = createToolCard({
    type: 'tool_use',
    toolUseId: 't1',
    name: 'TodoWrite',
    input: { todos: [{ content: 'Write', status: 'completed' }] },
  });
  assert.equal(fake(good.el).parts('todo').length, 1);
  assert.equal(fake(good.el).parts('tool-head').length, 0);
  for (const input of [{ todos: [null] }, { todos: 'x' }, null]) {
    const card = createToolCard({ type: 'tool_use', toolUseId: 't2', name: 'TodoWrite', input });
    assert.equal(fake(card.el).parts('todo').length, 0);
    assert.equal(fake(card.el).parts('tool-head').length, 1);
    assert.equal(card.el.hidden, false);
  }
});

test('an AskUserQuestion approval shows its questions; a malformed one gets the plain allow and deny card instead of throwing', () => {
  const answer = async () => {};
  const good = createApprovalCard({
    tool: 'AskUserQuestion',
    input: { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] },
    onAnswer: answer,
  });
  assert.equal(fake(good.el).parts('ask-option').length, 1);
  for (const input of [{ questions: [null] }, { questions: [{ question: 'Which?', options: [null] }] }, { questions: 5 }]) {
    const card = createApprovalCard({
      tool: 'AskUserQuestion',
      input,
      remember: { kind: 'tool', label: 'AskUserQuestion' },
      onAnswer: answer,
    });
    assert.equal(fake(card.el).parts('ask').length, 0);
    assert.equal(fake(card.el).parts('approval-input').length, 1);
    assert.deepEqual(
      fake(card.el)
        .all()
        .flatMap((el) => el.dataset.action ?? []),
      ['deny', 'always', 'allow'],
    );
  }
});

test('a MultiEdit whose edits are not all edits shows the ones that are', () => {
  const input = { file_path: '/work/a.js', edits: [null, 'x', { old_string: 'before', new_string: 'after' }, 7] };
  const card = createApprovalCard({ tool: 'MultiEdit', input, onAnswer: async () => {} });
  const [body] = fake(card.el).parts('diff-body');
  assert.ok(body, 'the diff is shown');
  assert.equal(body.textContent, '- before\n+ after\n');
  assert.doesNotThrow(() => createToolCard({ type: 'tool_use', toolUseId: 't1', name: 'MultiEdit', input: { edits: [null] } }));
});

test('a card settled while its answer was on the way stays settled when that answer fails', async () => {
  /** @type {(e: Error) => void} */
  let fail = () => {};
  const card = createApprovalCard({
    tool: 'Bash',
    input: { command: 'ls' },
    onAnswer: () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  });
  const buttons = fake(card.el).querySelectorAll('button');
  const allow = buttons.find((b) => b.dataset.action === 'allow');
  assert.ok(allow);
  for (const fn of allow.listeners.click ?? []) fn({});
  card.finish();
  fail(new Error('gone'));
  await new Promise((resolve) => setTimeout(resolve));
  assert.equal(card.el.dataset.state, 'resolved');
  assert.ok(buttons.every((b) => /** @type {{ disabled?: boolean }} */ (b).disabled === true));
  const alert = fake(card.el)
    .all()
    .find((el) => el.attributes.role === 'alert');
  assert.equal(alert?.hidden, true);
});

test('the options of a question are a group of toggle buttons, with one choice or several', () => {
  for (const multiSelect of [false, true]) {
    const card = createApprovalCard({
      tool: 'AskUserQuestion',
      input: { questions: [{ question: 'Which?', multiSelect, options: [{ label: 'A' }, { label: 'B' }] }] },
      onAnswer: async () => {},
    });
    const [options] = fake(card.el).parts('ask-options');
    assert.equal(options?.attributes.role, 'group');
    assert.ok(
      fake(card.el)
        .parts('ask-option')
        .every((b) => b.attributes['aria-pressed'] === 'false'),
    );
  }
});

/** @param {ReturnType<typeof createApprovalCard>} card */
const labelsOf = (card) =>
  Object.fromEntries(
    fake(card.el)
      .querySelectorAll('button')
      .map((b) => [b.dataset.action, b.textContent]),
  );

/**
 * Clicks a button of the card and waits for the answer to settle.
 * @param {ReturnType<typeof createApprovalCard>} card
 * @param {string} action
 */
async function press(card, action) {
  const btn = fake(card.el)
    .querySelectorAll('button')
    .find((b) => b.dataset.action === action);
  assert.ok(btn, action);
  for (const fn of btn.listeners.click ?? []) fn({});
  await new Promise((resolve) => setTimeout(resolve));
}

test('a browser tool that loads a page shows the URL the daemon reads, and a lasting allow names the site it holds for', async () => {
  const card = createApprovalCard({
    tool: 'mcp__browser__navigate',
    input: { url: 'example.com/docs' },
    url: 'https://example.com/docs',
    remember: { kind: 'origin', label: 'https://example.com' },
    onAnswer: async () => {},
  });
  assert.equal(fake(card.el).parts('approval-input')[0]?.textContent, 'https://example.com/docs');
  assert.equal(labelsOf(card).always, 'Always allow https://example.com this session');
  assert.equal(fake(card.el).attributes['aria-label'], 'Approval for Open a web page');
  // the settled card names the same site, not the tool
  await press(card, 'always');
  assert.equal(card.el.dataset.state, 'always');
  assert.equal(fake(card.el).parts('approval-status')[0]?.textContent, 'Always allow https://example.com this session');

  // an empty URL is a search to the daemon: the card shows that, and offers no lasting allow
  const search = createApprovalCard({
    tool: 'mcp__browser__navigate',
    input: { url: '' },
    url: 'https://duckduckgo.com/?q=',
    remember: null,
    onAnswer: async () => {},
  });
  assert.equal(fake(search.el).parts('approval-input')[0]?.textContent, 'https://duckduckgo.com/?q=');
  assert.deepEqual(Object.keys(labelsOf(search)).sort(), ['allow', 'deny']);
});

test('the lasting allow is worded from what the daemon would remember, and left out when it would remember nothing', async () => {
  /** @type {[string, unknown, ApprovalRule | null, string | undefined][]} */
  const cases = [
    ['Bash', { command: 'rm -rf build' }, { kind: 'command', label: 'rm -rf build' }, 'Always allow “rm -rf build” this session'],
    ['Bash', { command: 'echo hi' }, { kind: 'program', label: 'echo' }, 'Always allow “echo …” this session'],
    ['Bash', { command: 'cat a' }, { kind: 'program', label: 'cat', folder: '/proj' }, 'Always allow “cat …” in /proj this session'],
    ['Edit', { file_path: '/proj/a.ts' }, { kind: 'path', label: '/proj' }, 'Always allow Edit in /proj this session'],
    ['mcp__notes__add', { text: 'x' }, { kind: 'tool', label: 'mcp__notes__add' }, 'Always allow mcp__notes__add this session'],
    ['Write', { file_path: '/etc/hosts' }, null, undefined],
    ['Delete', { path: '/proj/a' }, null, undefined],
  ];
  for (const [tool, input, remember, label] of cases) {
    const card = createApprovalCard({ tool, input, remember, onAnswer: async () => {} });
    assert.equal(labelsOf(card).always, label, tool);
    if (!label) continue;
    await press(card, 'always');
    assert.equal(fake(card.el).parts('approval-status')[0]?.textContent, label, `${tool} settled`);
  }
  // without word from the daemon nothing lasting is offered
  assert.equal(labelsOf(createApprovalCard({ tool: 'Bash', input: { command: 'ls' }, onAnswer: async () => {} })).always, undefined);
});

test('lastingLabel keeps a long command to one line and cuts its middle, not its end', () => {
  const label = lastingLabel('Bash', { kind: 'command', label: `echo ${'x'.repeat(200)}\nnext` });
  assert.ok(label && label.length < 160 && !label.includes('\n'));
  // a trailing "…" is the mark of a program rule, so a clipped command must not end in one
  assert.match(label, /“echo x+ \[…\] x+ next” this session$/);
  assert.equal(lastingLabel('Bash', null), null);
});

test('lastingLabel names the folder of a command that runs in one', () => {
  const remember = /** @type {ApprovalRule} */ ({ kind: 'command', label: 'make' });
  assert.equal(lastingLabel('Bash', remember, { command: 'make', cwd: '/proj/sub' }), 'Always allow “make” in /proj/sub this session');
  assert.equal(lastingLabel('Bash', remember, { command: 'make' }), 'Always allow “make” this session');
  const card = createApprovalCard({ tool: 'Bash', input: { command: 'make', cwd: '/proj/sub' }, remember, onAnswer: async () => {} });
  assert.equal(labelsOf(card).always, 'Always allow “make” in /proj/sub this session');
});

test('nl: the lasting allow is translated', async () => {
  await loadTranslations('nl');
  try {
    assert.equal(lastingLabel('Bash', { kind: 'command', label: 'rm -rf build' }), '“rm -rf build” altijd toestaan in deze sessie');
    assert.equal(
      lastingLabel('Bash', { kind: 'command', label: 'make' }, { cwd: '/proj' }),
      '“make” in /proj altijd toestaan in deze sessie',
    );
    assert.equal(lastingLabel('Bash', { kind: 'program', label: 'echo' }), '“echo …” altijd toestaan in deze sessie');
    assert.equal(
      lastingLabel('Bash', { kind: 'program', label: 'cat', folder: '/proj' }),
      '“cat …” in /proj altijd toestaan in deze sessie',
    );
    assert.equal(lastingLabel('Edit', { kind: 'path', label: '/proj' }), 'Edit in /proj altijd toestaan in deze sessie');
    assert.equal(lastingLabel('x', { kind: 'origin', label: 'https://example.com' }), 'https://example.com altijd toestaan in deze sessie');
  } finally {
    await loadTranslations('en');
  }
});
