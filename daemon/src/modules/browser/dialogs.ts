// Answers the JavaScript dialogs (alert, confirm, prompt, leave-page) of the session's pages, so none holds up a page or a tool call, and tells the agent what they said.
import type { PWPage } from './connections.ts';

type PWDialog = import('playwright-core').Dialog;

/** How long an answer to a dialog may take; Playwright gets no answer when the dialog was closed meanwhile. */
export const ANSWER_TIMEOUT_MS = 5_000;
const MAX_MESSAGE = 500;

interface Watched {
  sid: string;
  /** A desktop view is the user's own browser as well: its dialogs are answered only while a tool runs on it. */
  desktop: boolean;
  busy: number;
  /** Dialogs of a desktop view that opened while no tool ran on it, left to the user. */
  open: Set<PWDialog>;
  /** Answers on their way: a tool call ends after them, so the next one does not meet a dialog that is still closing. */
  answering: Set<Promise<void>>;
}

/** The agent's answer to the session's next confirm, prompt or leave-page dialog, until the end of the tool call after the one that gave it. */
interface Armed {
  accept: boolean;
  text?: string;
  until: number;
}

export interface Dialogs {
  /** From now on the dialogs of `page`, and of the windows it opens, belong to `sid`. */
  watch(sid: string, page: PWPage, desktop: boolean): void;
  /** Runs `fn` while a tool works on `page`: a dialog it shows, or one left open on it, is answered. */
  during<T>(page: PWPage, fn: () => Promise<T>): Promise<T>;
  /** Wraps one tool call of the session; an armed answer it did not use runs out after the next call. */
  call<T>(sid: string, fn: () => Promise<T>): Promise<T>;
  /** The session's next confirm, prompt or leave-page dialog (one open now included) is answered so. */
  arm(sid: string, accept: boolean, text?: string): void;
  /** Whether an answer given with `arm` is still waiting for a dialog. */
  armed(sid: string): boolean;
  /** What the session's dialogs said since the last call. */
  take(sid: string): string[];
}

function quoted(s: string): string {
  const t = s.length > MAX_MESSAGE ? `${s.slice(0, MAX_MESSAGE)}…` : s;
  return JSON.stringify(t);
}

function noteOf(d: PWDialog, accept: boolean, text: string | undefined, armed: boolean): string {
  const msg = quoted(d.message());
  const hint = accept || armed ? '' : ' To accept the next one, call dialog with accept: true first.';
  switch (d.type()) {
    case 'alert':
      return `The page showed an alert: ${msg}`;
    case 'confirm':
      return `The page showed a confirm, which was ${accept ? 'accepted' : 'dismissed'}: ${msg}.${hint}`;
    case 'prompt':
      return `The page showed a prompt, which was ${accept ? `answered with ${quoted(text ?? d.defaultValue())}` : 'dismissed'}: ${msg}.${hint}`;
    default:
      return `The page asked before it was left, which was ${accept ? 'accepted, so it was left' : 'dismissed, so it stayed'}.${hint}`;
  }
}

/** `answerTimeoutMs`: see ANSWER_TIMEOUT_MS. */
export function createDialogs({ answerTimeoutMs = ANSWER_TIMEOUT_MS } = {}): Dialogs {
  const pages = new WeakMap<PWPage, Watched>();
  const notes = new Map<string, string[]>();
  const armed = new Map<string, Armed>();
  const calls = new Map<string, number>();

  /** The note goes in before the answer, so a tool call that ends while the answer is on its way still reports it. */
  async function answer(w: Watched, d: PWDialog): Promise<void> {
    w.open.delete(d);
    const arm = d.type() === 'alert' ? undefined : armed.get(w.sid);
    if (arm) armed.delete(w.sid);
    const accept = d.type() === 'alert' || !!arm?.accept;
    const text = d.type() === 'prompt' && accept ? (arm?.text ?? d.defaultValue()) : undefined;
    const sid = w.sid;
    const said = noteOf(d, accept, text, !!arm);
    let n = notes.get(sid);
    if (!n) {
      n = [];
      notes.set(sid, n);
    }
    n.push(said);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('no answer')), answerTimeoutMs);
    });
    try {
      await Promise.race([accept ? d.accept(text) : d.dismiss(), late]);
    } catch {
      // the user answered it in the app first, or the page went away
      const left = notes.get(sid);
      const i = left?.indexOf(said) ?? -1;
      if (left && i >= 0) left.splice(i, 1);
      if (arm && !armed.has(sid)) armed.set(sid, arm);
    } finally {
      clearTimeout(timer);
    }
  }

  function start(w: Watched, d: PWDialog): void {
    const p = answer(w, d);
    w.answering.add(p);
    void p.finally(() => w.answering.delete(p));
  }

  function watch(sid: string, page: PWPage, desktop: boolean): void {
    const had = pages.get(page);
    if (had) {
      had.sid = sid;
      had.desktop = desktop;
      return;
    }
    const w: Watched = { sid, desktop, busy: 0, open: new Set(), answering: new Set() };
    pages.set(page, w);
    // a listener stops Playwright from dismissing every dialog itself, which left the user no say in a desktop view
    page.on('dialog', (d) => {
      if (w.desktop && w.busy === 0) w.open.add(d);
      else start(w, d);
    });
    page.on('dialogclosed', (d) => w.open.delete(d));
    page.on('popup', (p) => {
      const cur = pages.get(page);
      if (cur) watch(cur.sid, p, cur.desktop);
    });
  }

  return {
    watch,
    async during(page, fn) {
      const w = pages.get(page);
      if (!w) return fn();
      w.busy++;
      try {
        for (const d of w.open) start(w, d);
        return await fn();
      } finally {
        await Promise.all(w.answering);
        w.busy--;
      }
    },
    async call(sid, fn) {
      const n = (calls.get(sid) ?? 0) + 1;
      calls.set(sid, n);
      try {
        return await fn();
      } finally {
        const a = armed.get(sid);
        if (a && a.until <= n) armed.delete(sid);
      }
    },
    arm(sid, accept, text) {
      armed.set(sid, { accept, text, until: (calls.get(sid) ?? 0) + 1 });
    },
    armed: (sid) => armed.has(sid),
    take(sid) {
      const n = notes.get(sid) ?? [];
      notes.delete(sid);
      return n;
    },
  };
}
