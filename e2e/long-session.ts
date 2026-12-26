// A long session written straight into the e2e daemon's database: markdown, code blocks, tool cards and pictures, like a real one.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionMessage } from '../protocol/index.ts';
import { E2E_DIR } from './env.ts';
import { daemonRequest, e2eInfo } from './helpers.ts';

const PICTURE = readFileSync(join(import.meta.dirname, '..', 'web', 'apple-touch-icon.png')).toString('base64');

const CODE = Array.from({ length: 18 }, (_, i) => `  const value${i} = await load('item-${i}', { retries: ${i % 4} });`).join('\n');

/** `n` messages in turns of four: a question (every 25th with a picture), a reply with tool calls, a note, an answer. Message `i` has id `m<i>`. */
export function longMessages(n: number): SessionMessage[] {
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
  return Array.from({ length: n }, (_, i): SessionMessage => {
    const id = `m${i}`;
    const turn = Math.floor(i / 4);
    switch (i % 4) {
      case 0:
        return {
          id,
          role: 'user',
          createdAt: at(i),
          parts: [
            ...(turn % 25 === 0 ? [{ type: 'image' as const, mediaType: 'image/png', data: PICTURE }] : []),
            { type: 'text', text: `Question ${turn}: why does the loader in src/load.ts retry ${turn % 4} times?` },
          ],
        };
      case 1:
        return {
          id,
          role: 'assistant',
          createdAt: at(i),
          parts: [
            { type: 'text', text: `Let me look at **src/load.ts** for turn ${turn}.` },
            { type: 'tool_use', toolUseId: `t${turn}a`, name: 'Read', input: { file_path: '/tmp/project/src/load.ts' } },
            { type: 'tool_result', toolUseId: `t${turn}a`, content: `export async function load() {\n${CODE}\n}` },
            {
              type: 'tool_use',
              toolUseId: `t${turn}b`,
              name: 'Bash',
              input: { command: `grep -rn retries src | head -${(turn % 9) + 1}` },
            },
            { type: 'tool_result', toolUseId: `t${turn}b`, content: 'src/load.ts:3: retries\nsrc/load.ts:9: retries' },
          ],
        };
      case 2:
        return { id, role: 'system', createdAt: at(i), parts: [{ type: 'text', text: `Turn ${turn} used 2 tools.` }] };
      default:
        return {
          id,
          role: 'assistant',
          createdAt: at(i),
          parts: [
            {
              type: 'text',
              text: [
                `## Answer ${turn}`,
                '',
                `The loader retries **${turn % 4}** times because of \`retries\` in the options. In short:`,
                '',
                '- the first call reads the cache',
                '- a miss goes to the network, see [load.ts](src/load.ts)',
                '- errors back off exponentially',
                '',
                '```ts',
                `export async function load${turn}() {`,
                CODE,
                '}',
                '```',
                '',
                '| option | default |',
                '| --- | --- |',
                `| retries | ${turn % 4} |`,
              ].join('\n'),
            },
          ],
        };
    }
  });
}

/** Writes a session with `n` messages (see `longMessages`, their ids prefixed with the session's: `<id>-m<i>`) and returns its id; `drop` removes it again. */
export async function seedLongSession(
  n: number,
  title = 'Long session',
  extra: SessionMessage[] = [],
): Promise<{ id: string; drop: () => Promise<void> }> {
  const { openDb } = await import('../daemon/src/core/db.ts');
  const { SessionStore } = await import('../daemon/src/sessions/store.ts');
  const db = openDb(join(E2E_DIR, 'home', 'ezai.db'));
  const store = new SessionStore(db);
  const id = randomUUID();
  const now = new Date().toISOString();
  store.tx(() => {
    store.insert({
      id,
      kind: 'code',
      profileId: 'personal',
      model: 'sonnet',
      cwd: e2eInfo().work,
      title,
      status: 'idle',
      permissionMode: 'ask',
      createdAt: now,
      updatedAt: now,
      parentId: null,
      transferredFrom: null,
      background: false,
      sdkSessionId: null,
      effort: 'default',
      browser: true,
      archived: false,
      context: null,
    });
    for (const m of [...longMessages(n), ...extra]) store.addMessage(id, { ...m, id: `${id}-${m.id}` });
  });
  db.close();
  return { id, drop: async () => void (await daemonRequest('sessions.delete', { id })) };
}
