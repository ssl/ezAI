import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { bothKinds, fakeClient, fakeDom, loadTranslations, profile, session } from './helpers.js';

fakeDom();
const { createSendQueue } = await import('../../web/components/session/send-queue.js');
const { createSender } = await import('../../web/components/session/sender.js');
const { createSessionData } = await import('../../web/components/session/session-data.js');
const { t } = await import('../../web/core/ui.js');
before(() => loadTranslations('en'));

/**
 * A sender on an idle session; `apply` flushes the queue, as the session view does on every change.
 * @param {(op: string, params: Record<string, unknown>) => unknown} reply answers `sessions.send` and `sessions.upload`
 * @param {Partial<Profile>} [account]
 */
function setup(reply, account, models = /** @type {ModelOption[]} */ ([])) {
  const data = createSessionData(() => [profile(account)]);
  data.setSession(session(models[0] ? { model: models[0].id } : {}));
  data.setModels(models);
  /** @type {string[]} */
  const sent = [];
  /** @type {number[]} images per message that went out */
  const sentImages = [];
  /** @type {unknown[]} the attachments param of each message that went out */
  const sentFiles = [];
  /** @type {Record<string, unknown>[]} */
  const uploads = [];
  /** @type {unknown[]} */
  const failures = [];
  /** @type {string[]} every status the session was given */
  const statuses = [];
  /** @type {string[]} */
  const returned = [];
  const queue = createSendQueue();
  const pending = { el: document.createElement('div'), text: '' };
  const sender = createSender({
    client: fakeClient({
      reply: (op, params) => {
        if (op === 'sessions.send' && 'prompt' in params) {
          sent.push(String(params.prompt));
          sentImages.push('images' in params && Array.isArray(params.images) ? params.images.length : 0);
          sentFiles.push('attachments' in params ? params.attachments : null);
        }
        if (op === 'sessions.upload') uploads.push(/** @type {Record<string, unknown>} */ (params));
        return reply(op, /** @type {Record<string, unknown>} */ (params));
      },
    }),
    id: 's1',
    data,
    transcript: { addPending: () => pending, dropPending() {} },
    queue,
    toBottom() {},
    returnText: (text) => returned.push(text),
    runBuiltin: () => false,
    apply(next) {
      statuses.push(next.status);
      data.setSession(next);
      sender.flushQueue();
    },
    fail: (e) => failures.push(e),
    isDisposed: () => false,
  });
  return { sender, data, queue, sent, sentImages, sentFiles, uploads, failures, statuses, returned };
}

test('a waiting message the daemon refuses stays in the queue, in front, and is not tried again at once', async () => {
  const { sender, queue, sent, failures } = setup(() => {
    throw Object.assign(new Error('daemon away'), { code: 'unavailable' });
  });
  queue.push('first', [], []);
  queue.push('second', [], []);
  await sender.flushQueue();
  assert.deepEqual(sent, ['first'], 'one attempt: the failure does not start the next message, or the same one again');
  assert.equal(failures.length, 1);
  assert.equal(queue.size(), 2);
  assert.deepEqual(queue.shift(), { text: 'first', images: [], files: [] });
  assert.deepEqual(queue.shift(), { text: 'second', images: [], files: [] });
});

test('a waiting message that goes out leaves the queue', async () => {
  const { sender, queue, sent, failures } = setup(() => ({}));
  queue.push('first', [], []);
  await sender.flushQueue();
  assert.deepEqual(sent, ['first']);
  assert.equal(queue.size(), 0);
  assert.deepEqual(failures, []);
});

const image = { mediaType: 'image/png', data: 'AAAA' };

test('images go out with the message on an account that takes them', async () => {
  const { sender, sent, sentImages, failures } = setup(() => ({}));
  assert.equal(await sender.send('look', [image]), true);
  assert.deepEqual(sent, ['look']);
  assert.deepEqual(sentImages, [1]);
  assert.deepEqual(failures, []);
});

test('images for an account that refuses them are never sent: the text goes alone and the user is told', async () => {
  const { sender, sent, sentImages, failures } = setup(() => ({}), { images: false, kinds: bothKinds(false) });
  assert.equal(await sender.send('look', [image]), true);
  assert.deepEqual(sent, ['look']);
  assert.deepEqual(sentImages, [0]);
  assert.deepEqual(
    failures.map((e) => (e instanceof Error ? e.message : e)),
    [t('session.composer.imagesIgnored')],
  );
  assert.equal(await sender.send('', [image]), true);
  assert.deepEqual(sent, ['look'], 'nothing is left to send without the images');
});

test("the session's model decides about images: one without vision gets the text alone", async () => {
  const { sender, sentImages, failures } = setup(() => ({}), {}, [
    { id: 'blind', label: 'Blind', profileType: 'api', kinds: bothKinds(false) },
  ]);
  assert.equal(await sender.send('look', [image]), true);
  assert.deepEqual(sentImages, [0]);
  assert.equal(failures.length, 1);
});

test('a send the daemon refuses for a reached limit sets that status once, and is no error line', async () => {
  const { sender, statuses, failures } = setup(() => {
    throw Object.assign(new Error('limit'), { code: 'limit_reached' });
  });
  assert.equal(await sender.send('hello'), false);
  assert.deepEqual(statuses, ['running', 'limit_reached']);
  assert.deepEqual(failures, []);
});

test('a send that fails for another reason puts the status back and says why', async () => {
  const { sender, statuses, failures } = setup(() => {
    throw Object.assign(new Error('daemon away'), { code: 'unavailable' });
  });
  assert.equal(await sender.send('hello'), false);
  assert.deepEqual(statuses, ['running', 'idle']);
  assert.equal(failures.length, 1);
});

test('stopping the turn hands the waiting messages back to the field as one text', async () => {
  const { sender, queue, returned } = setup(() => ({}));
  queue.push('first', [], []);
  queue.push('second', [], []);
  await sender.interrupt();
  assert.deepEqual(returned, ['first\nsecond']);
  assert.equal(queue.size(), 0);
});

/** @param {string} name @param {string} text @returns {Attachment} */
const attached = (name, text) => ({ name, size: text.length, mediaType: 'text/plain', text: true, file: new File([text], name) });

test('files go up before the message, which names their uploads', async () => {
  const { sender, sentFiles, uploads, failures } = setup((op, p) =>
    op === 'sessions.upload' ? { id: `up-${p.name}`, received: Number(p.size) } : {},
  );
  assert.equal(await sender.send('read these', [], [attached('a.md', 'aa'), attached('b.md', 'bbb')]), true);
  assert.deepEqual(
    uploads.map((u) => [u.name, u.size, u.data]),
    [
      ['a.md', 2, 'YWE='],
      ['b.md', 3, 'YmJi'],
    ],
  );
  assert.deepEqual(sentFiles, [['up-a.md', 'up-b.md']]);
  assert.deepEqual(failures, []);
});

test('a file that cannot go up stops the message: it is not sent, and the field gets it back', async () => {
  const { sender, sent, statuses, failures } = setup((op) => {
    if (op === 'sessions.upload') throw Object.assign(new Error('a.md is larger than 25 MB'), { code: 'bad_request' });
    return {};
  });
  assert.equal(await sender.send('read', [], [attached('a.md', 'aa')]), false);
  assert.deepEqual(sent, []);
  assert.deepEqual(statuses, ['running', 'idle']);
  assert.equal(failures.length, 1);
});

test('a message with files that waits for the turn keeps its uploads, and goes out with them later', async () => {
  let busy = true;
  const { sender, data, queue, sentFiles, uploads } = setup((op, p) => {
    if (op === 'sessions.upload') return { id: `up-${p.name}`, received: Number(p.size) };
    if (busy) throw Object.assign(new Error('running'), { code: 'conflict' });
    return {};
  });
  data.setSession(session({ status: 'running' }));
  assert.equal(await sender.send('later', [], [attached('a.md', 'aa')]), true);
  assert.equal(queue.size(), 1);
  busy = false;
  data.setSession(session({ status: 'idle' }));
  await sender.flushQueue();
  assert.equal(queue.size(), 0);
  assert.equal(uploads.length, 1, 'uploaded once');
  assert.deepEqual(sentFiles.at(-1), ['up-a.md']);
});
