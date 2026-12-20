// A sent message shows at once, is taken back when the daemon refuses it, and is queued when the engine is busy.
import { takesImages } from '../../core/accounts-data.js';
import { uploadAll } from '../../core/attachments.js';
import { t } from '../../core/ui.js';

/**
 * @typedef {object} SenderOptions
 * @property {Client} client
 * @property {string} id session id
 * @property {import('./session-data.js').SessionData} data
 * @property {Pick<import('./transcript.js').Transcript, 'addPending' | 'dropPending'>} transcript
 * @property {ReturnType<typeof import('./send-queue.js').createSendQueue>} queue
 * @property {(force?: boolean) => void} toBottom
 * @property {(text: string) => void} returnText puts text back in the field, in front of what is typed there
 * @property {(text: string) => boolean} runBuiltin true when the app handled the slash command itself
 * @property {(session: Session) => void} apply
 * @property {(e: unknown) => void} fail shows an error
 * @property {() => boolean} isDisposed
 */

/** @param {SenderOptions} options */
export function createSender({ client, id, data, transcript, queue, toBottom, returnText, runBuiltin, apply, fail, isDisposed }) {
  /**
   * Resolves to whether the composer may be emptied.
   * @param {string} text
   * @param {ImagePayload[]} [images]
   * @param {Attachment[]} [files]
   */
  async function send(text, images = [], files = []) {
    const session = data.session;
    if (!session) return false;
    // a queued message can outlive a switch to an account that refuses images
    if (images.length && !takesImages(data.profileOf(session.profileId), data.currentModel(), session.kind)) {
      images = [];
      fail(new Error(t('session.composer.imagesIgnored')));
      if (!text && !files.length) return true;
    }
    const raw = text;
    // a saved prompt goes out as its text, so every engine gets it; the app's own commands cannot be one
    const expanded = text.startsWith('/') ? data.expand(text) : null;
    if (expanded !== null) text = expanded;
    else if (!images.length && !files.length && text.startsWith('/') && runBuiltin(text)) return true;
    const wasRunning = data.running();
    const entry = transcript.addPending(text, images, files);
    toBottom(true);
    if (!wasRunning) apply({ ...session, status: 'running' });
    try {
      files = await uploadAll(client, files);
      await client.request('sessions.send', {
        id,
        prompt: text,
        ...(images.length ? { images } : {}),
        ...(files.length ? { attachments: files.map((a) => String(a.id)) } : {}),
      });
      return true;
    } catch (e) {
      if (isDisposed()) return true;
      const code = /** @type {RequestError | null | undefined} */ (e)?.code;
      transcript.dropPending(entry);
      if (wasRunning) {
        // the engine cannot take a message mid-turn
        if (code === 'conflict') {
          queue.push(raw, images, files);
          return true;
        }
        fail(e);
        return false;
      }
      // events may have changed the session meanwhile; only the optimistic status is undone
      const now = data.session ?? session;
      const undone = data.prevStatus === 'running' ? 'idle' : data.prevStatus;
      apply({ ...now, status: code === 'limit_reached' ? 'limit_reached' : undone });
      if (code !== 'limit_reached') fail(e);
      return false;
    }
  }

  // a failed send sets the session idle again, which would flush the next message
  let flushing = false;

  return {
    send,
    async flushQueue() {
      if (flushing || !queue.size() || data.session?.status !== 'idle') return;
      const next = queue.shift();
      if (!next) return;
      flushing = true;
      const sent = await send(next.text, next.images, next.files);
      flushing = false;
      if (!sent && !isDisposed()) queue.unshift(next);
    },
    /** Stops the turn; queued text goes back into the composer. */
    async interrupt() {
      if (queue.size()) returnText(queue.drainText());
      try {
        await client.request('sessions.interrupt', { id });
      } catch (e) {
        fail(e);
      }
    },
  };
}
