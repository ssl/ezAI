import { copyButton } from '../../core/copy.js';
import { h, icon, t } from '../../core/ui.js';
import { createLive, fromLabel, messageWrap, noteRow, renderMessageNodes, userBubble } from './message.js';
import { createApprovalCard, createToolCard } from './toolcall.js';

/**
 * @param {SessionMessage} msg
 * @param {string} joiner
 */
const textOf = (msg, joiner) =>
  (msg.parts ?? [])
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join(joiner);

/** @typedef {import('./message.js').LiveBubble} LiveBubble */
/** @typedef {import('./toolcall.js').ApprovalKind} ApprovalKind */
/** @typedef {import('./toolcall.js').ApprovalExtra} ApprovalExtra */
/**
 * An own message that is shown but not yet confirmed by the daemon.
 * @typedef {{ text: string, el: HTMLElement }} PendingMessage
 */
/** @typedef {ReturnType<typeof createTranscript>} Transcript */

/**
 * @param {object} deps
 * @param {(node: HTMLElement) => HTMLElement} deps.append
 * @param {(force?: boolean) => void} deps.scroll
 * @param {() => boolean} deps.canRewind files can be put back (Claude Code)
 * @param {() => boolean} deps.canUndo the conversation can be taken back
 * @param {(messageId: string, anchor: HTMLElement) => void} deps.onRewind
 * @param {(noteId: string) => void} deps.onUndoNote takes back the turn of a model switch note
 * @param {(input: unknown, older: boolean) => void} deps.onToolInput `older` while an older page is drawn
 * @param {(ref: string) => Promise<string>} [deps.output] the whole of a tool's output that came cut short
 * @param {(aid: string, kind: ApprovalKind, extra?: ApprovalExtra) => Promise<void>} deps.onAnswer
 */
export function createTranscript({ append, scroll, canRewind, canUndo, onRewind, onUndoNote, onToolInput, onAnswer, output }) {
  /** Ids of the messages on screen. @type {Set<string>} */
  const seen = new Set();
  /** Tool call id → card. @type {Map<string, import('./toolcall.js').ToolCard>} */
  const cards = new Map();
  /** Results that arrived before their tool call. @type {Map<string, MessagePartOf<'tool_result'>>} */
  const orphans = new Map();
  /** Subagent steps whose Task/Agent card is on an older page not loaded yet. @type {Map<string, HTMLElement[]>} */
  const parked = new Map();
  /** Steps of subagents whose list is closed, as data: drawn when it opens. Tool call id of the subagent's card → its steps. @type {Map<string, MessagePart[]>} */
  const folded = new Map();
  /** A tool call that waits in there → the card it waits under. @type {Map<string, string>} */
  const under = new Map();
  let unfolded = false;
  /** Messages that are here but not drawn yet (older-pages.js). @type {Set<string>} */
  const coming = new Set();
  /** Message id → the bubble that is being streamed. @type {Map<string, LiveBubble>} */
  const lives = new Map();
  /** Approval id → card. @type {Map<string, import('./toolcall.js').ApprovalCard>} */
  const approvals = new Map();
  /** @type {PendingMessage[]} */
  const pending = [];
  /** Ids that were on screen before the last reset, kept while own messages wait for their confirmation. @type {Set<string>} */
  let before = new Set();
  let disposed = false;
  /** Where rendered rows go: the end of the list, or the rows of an older page while that is drawn. */
  let put = append;
  /** An older page is being drawn. */
  let drawingOlder = false;

  /**
   * Null when the card is already shown.
   * @param {MessagePartOf<'tool_use'>} part
   */
  function ensureCard(part) {
    onToolInput(part.input, drawingOlder);
    if (cards.has(part.toolUseId)) return null;
    const card = createToolCard(part, { output, onSteps: () => unfold(part.toolUseId) });
    cards.set(part.toolUseId, card);
    const early = orphans.get(part.toolUseId);
    if (early) {
      card.setResult(early);
      orphans.delete(part.toolUseId);
    }
    for (const step of parked.get(part.toolUseId) ?? []) card.addStep(step);
    parked.delete(part.toolUseId);
    return card.el;
  }
  /** @param {MessagePartOf<'tool_result'>} part */
  function attachResult(part) {
    const card = cards.get(part.toolUseId);
    if (card) card.setResult(part);
    else orphans.set(part.toolUseId, part);
  }
  /**
   * Keeps a step as data while nobody looks at it: a subagent makes hundreds. False when it has to be drawn now.
   * @param {MessagePart} part
   */
  function fold(part) {
    const parent = part.parentToolUseId;
    if (unfolded || !parent) return false;
    const card = cards.get(parent);
    const root = under.get(parent) ?? (card && !card.stepsOpen() ? parent : null);
    if (!root || (part.type === 'tool_result' && cards.has(part.toolUseId))) return false;
    if (part.type === 'tool_use') {
      if (cards.has(part.toolUseId) || under.has(part.toolUseId)) return true;
      onToolInput(part.input, drawingOlder);
      under.set(part.toolUseId, root);
    } else if (part.type === 'text' ? !part.text?.trim() : part.type !== 'tool_result') return true;
    const list = folded.get(root) ?? [];
    list.push(part);
    folded.set(root, list);
    if (root === parent && part.type !== 'tool_result') card?.countStep();
    return true;
  }
  /** @param {string} root */
  function unfold(root) {
    const steps = folded.get(root);
    if (!steps) return;
    folded.delete(root);
    for (const [id, r] of under) if (r === root) under.delete(id);
    for (const step of steps) subPart(step, step.parentToolUseId === root);
  }
  /**
   * Parts produced inside a subagent go into the card of the Task/Agent tool that started it.
   * @param {MessagePart} part
   * @param {boolean} [counted] a step that was folded until now
   */
  function subPart(part, counted = false) {
    if (!counted && fold(part)) return;
    if (part.type === 'tool_result') {
      attachResult(part);
      return;
    }
    /** @type {HTMLElement | null} */
    let node = null;
    if (part.type === 'tool_use') node = ensureCard(part);
    else if (part.type === 'text' && part.text?.trim()) node = h('div', { 'data-part': 'subagent-text' }, part.text);
    if (!node) return;
    const parentId = part.parentToolUseId;
    const parent = parentId ? cards.get(parentId) : null;
    if (parent) parent.addStep(node, counted);
    else if (parentId) parked.set(parentId, [...(parked.get(parentId) ?? []), node]);
    else put(node);
  }
  const handlers = { toolUse: ensureCard, toolResult: attachResult, subPart: (/** @type {MessagePart} */ part) => subPart(part) };

  /**
   * @param {HTMLElement} wrap
   * @param {string} messageId
   */
  function addRewind(wrap, messageId) {
    const files = canRewind();
    if ((!files && !canUndo()) || wrap.querySelector('[data-part="rewind"]')) return;
    const label = t(files ? 'session.undo.menu' : 'session.undo.here');
    wrap.append(
      h(
        'button',
        {
          type: 'button',
          class: 'ez-btn',
          'data-variant': 'ghost',
          'data-size': 'icon',
          'data-part': 'rewind',
          title: label,
          'aria-label': label,
          'aria-haspopup': files ? 'menu' : null,
          onclick: (/** @type {MouseEvent} */ e) => onRewind(messageId, /** @type {HTMLElement} */ (e.currentTarget)),
        },
        icon('undo'),
      ),
    );
  }
  /**
   * @param {HTMLElement} note
   * @param {SessionMessage} msg
   */
  function addNoteUndo(note, msg) {
    if (!msg.switch || !canUndo()) return;
    note.append(
      ' ',
      h(
        'button',
        { type: 'button', class: 'ez-btn', 'data-variant': 'ghost', 'data-part': 'note-undo', onclick: () => onUndoNote(msg.id) },
        t('session.undo.message'),
      ),
    );
  }
  /**
   * @param {HTMLElement} wrap
   * @param {SessionMessage} msg
   */
  function addCopy(wrap, msg) {
    if (msg.role !== 'assistant' || wrap.querySelector('[data-part="msg-copy"]')) return;
    const text = textOf(msg, '\n\n').trim();
    if (text) wrap.append(copyButton({ text, iconOnly: true, variant: 'ghost', part: 'msg-copy' }));
  }

  /**
   * @param {SessionMessage} msg
   * @param {LiveBubble | null} live the bubble this message was streamed into
   */
  function render(msg, live) {
    const nodes = renderMessageNodes(msg, handlers);
    if (live) {
      live.wrap.replaceChildren(...nodes);
      live.wrap.dataset.id = msg.id;
      addCopy(live.wrap, msg);
      return;
    }
    // tool cards are rows of their own; text bubbles get a message wrapper
    let from = fromLabel(msg);
    for (const node of nodes) {
      if (node.dataset?.part === 'tool-call') {
        put(node);
        continue;
      }
      const wrap = put(messageWrap(msg, from ? [from, node] : [node]));
      from = null;
      if (msg.role === 'user') addRewind(wrap, msg.id);
      if (msg.role === 'system') addNoteUndo(node, msg);
      addCopy(wrap, msg);
    }
  }

  /**
   * A message that cannot be rendered becomes a line saying so, so the rest of the conversation still appears.
   * @param {SessionMessage} msg
   * @param {LiveBubble | null} live
   */
  function show(msg, live) {
    try {
      render(msg, live);
    } catch (e) {
      console.error('message could not be rendered', msg.id, e);
      put(noteRow(t('session.error.render'), 'error'));
    }
  }

  /**
   * The daemon confirms a message already shown as pending: that bubble is marked instead of adding one.
   * @param {SessionMessage} msg
   */
  function confirmPending(msg) {
    const text = textOf(msg, '\n');
    const confirmed = pending.find((p) => p.text === text);
    if (!confirmed) return false;
    pending.splice(pending.indexOf(confirmed), 1);
    const { el } = confirmed;
    el.dataset.pending = 'false';
    el.dataset.id = msg.id;
    addRewind(el, msg.id);
    renderMessageNodes(msg, { toolUse: () => null, toolResult: attachResult });
    return true;
  }

  return {
    /** @param {SessionMessage} msg */
    history(msg) {
      seen.add(msg.id);
      // a message that is new since the reset and reads like a waiting one is that one, confirmed while the connection was away
      if (msg.role === 'user' && pending.length && !before.has(msg.id)) {
        const text = textOf(msg, '\n');
        const at = pending.findIndex((p) => p.text === text);
        if (at >= 0) pending.splice(at, 1);
      }
      show(msg, null);
    },

    /** These come later through `older`: an event about one of them adds nothing. @param {SessionMessage[]} msgs */
    expect(msgs) {
      for (const m of msgs) coming.add(m.id);
    },
    /** Draws every folded step, for what needs the whole conversation on screen. */
    unfoldAll() {
      unfolded = true;
      while (folded.size) for (const root of [...folded.keys()]) unfold(root);
    },

    /**
     * Draws messages that come before everything shown and returns their rows, for the caller to put on top.
     * @param {SessionMessage[]} msgs oldest first
     * @returns {HTMLElement[]}
     */
    older(msgs) {
      /** @type {HTMLElement[]} */
      const rows = [];
      put = (node) => {
        rows.push(node);
        return node;
      };
      drawingOlder = true;
      try {
        for (const msg of msgs) {
          coming.delete(msg.id);
          if (seen.has(msg.id)) continue;
          seen.add(msg.id);
          show(msg, null);
        }
      } finally {
        put = append;
        drawingOlder = false;
      }
      return rows;
    },

    /**
     * Once no older page is left, steps whose card never came show as rows of their own; returns them, oldest first.
     * @returns {HTMLElement[]}
     */
    unpark() {
      const rows = [...parked.values()].flat();
      parked.clear();
      return rows;
    },

    /** @param {SessionMessage} msg */
    message(msg) {
      if (seen.has(msg.id) || coming.has(msg.id)) return;
      seen.add(msg.id);
      if (msg.role === 'user' && confirmPending(msg)) return;
      if (msg.role === 'assistant') {
        const live = lives.get(msg.id) ?? (lives.size === 1 ? [...lives.values()][0] : null);
        if (live) {
          lives.delete(live.id);
          live.drain(() => {
            if (disposed) return;
            live.dispose();
            show(msg, live);
            scroll();
          });
          return;
        }
      }
      show(msg, null);
    },

    /** @param {ClientEvents['session.delta']} e */
    delta(e) {
      // a delta held back while the history loaded can belong to a message the history already shows
      if (seen.has(e.messageId) || coming.has(e.messageId)) return;
      let live = lives.get(e.messageId);
      if (!live) {
        live = createLive(e.messageId);
        lives.set(e.messageId, live);
        append(live.wrap);
      }
      live.push(e.part, e.text, () => scroll(), e.catchUp);
    },

    /** @param {MessagePart} part */
    tool(part) {
      if (part.parentToolUseId) {
        subPart(part);
        return;
      }
      if (part.type === 'tool_result') {
        attachResult(part);
        return;
      }
      if (part.type !== 'tool_use') return;
      const node = ensureCard(part);
      if (node) append(node);
    },

    /** @param {PendingApproval} e */
    approval(e) {
      if (approvals.has(e.aid)) return;
      /** @param {unknown} input */
      const create = (input) =>
        createApprovalCard({
          tool: e.tool,
          input,
          remember: e.remember,
          url: e.url,
          onAnswer: (kind, extra) => onAnswer(e.aid, kind, extra),
        });
      let card;
      try {
        card = create(e.input);
      } catch (err) {
        // a question that cannot be drawn must still be answerable, or the session waits forever
        console.error('approval could not be rendered', e.aid, err);
        card = create({});
      }
      approvals.set(e.aid, card);
      append(card.el);
    },
    settleApprovals() {
      for (const card of approvals.values()) card.finish('resolved');
    },

    /**
     * Returns the entry to pass to `dropPending` when sending fails.
     * @param {string} text
     * @param {ImagePayload[]} [images]
     * @param {Attachment[]} [files]
     * @returns {PendingMessage}
     */
    addPending(text, images, files) {
      const entry = { text, el: append(userBubble(text, true, images, files)) };
      pending.push(entry);
      return entry;
    },
    /** @param {PendingMessage} entry */
    dropPending(entry) {
      const at = pending.indexOf(entry);
      if (at >= 0) pending.splice(at, 1);
      entry.el.remove();
    },

    /** After the history is drawn again: own messages the daemon has not confirmed go back at the end. */
    showPending() {
      before = new Set();
      for (const entry of pending) append(entry.el);
    },

    /** Forgets what is on screen; own messages still waiting for their confirmation are kept for `showPending`. */
    reset() {
      for (const live of lives.values()) live.dispose();
      before = pending.length ? new Set(seen) : new Set();
      seen.clear();
      cards.clear();
      orphans.clear();
      parked.clear();
      folded.clear();
      under.clear();
      coming.clear();
      lives.clear();
      approvals.clear();
    },
    dispose() {
      disposed = true;
      for (const live of lives.values()) live.dispose();
    },
  };
}
