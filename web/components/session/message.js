import { fmtBytes, fmtNumber } from '../../core/format.js';
import { imageSrc, loadWhenNear, openLightbox } from '../../core/images.js';
import { h, icon, t } from '../../core/ui.js';
import { renderMarkdown } from './markdown.js';

/**
 * @param {ImagePayload} im
 * @returns {HTMLImageElement}
 */
export function imageEl(im) {
  /** @type {HTMLImageElement} */
  const img = h('img', {
    'data-part': 'message-image',
    src: im.ref ? null : imageSrc(im),
    alt: t('session.image'),
    loading: 'lazy',
    // an image opens like a button, also from the keyboard
    role: 'button',
    tabindex: '0',
    onclick: () => img.src && openLightbox(img.src),
    onkeydown: (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      if (img.src) openLightbox(img.src);
    },
  });
  if (im.ref) loadWhenNear(img, im.ref);
  return img;
}

/**
 * The files sent along with a message.
 * @param {Array<{ name: string, size: number, path?: string }>} files
 */
function filesEl(files) {
  return h(
    'div',
    { 'data-part': 'message-files' },
    files.map((f) =>
      h(
        'span',
        { 'data-part': 'message-file', title: f.path ?? f.name },
        icon('file'),
        h('span', { 'data-part': 'message-file-name' }, f.name),
        h('span', { 'data-part': 'message-file-size' }, fmtBytes(f.size)),
      ),
    ),
  );
}

/**
 * The text of a user message with what was sent along.
 * @param {string} text
 * @param {ImagePayload[]} images
 * @param {Array<{ name: string, size: number, path?: string }>} files
 */
const userContent = (text, images, files) =>
  h(
    'div',
    { 'data-part': 'message-user' },
    images.length ? h('div', { 'data-part': 'message-images' }, images.map(imageEl)) : null,
    files.length ? filesEl(files) : null,
    text || null,
  );

/**
 * `pending` while the daemon has not confirmed the message.
 * @param {string} text
 * @param {boolean} [pending]
 * @param {ImagePayload[]} [images]
 * @param {Attachment[]} [files]
 * @returns {HTMLDivElement}
 */
export function userBubble(text, pending = false, images = [], files = []) {
  return h(
    'div',
    { 'data-part': 'message', 'data-role': 'user', 'data-pending': pending ? 'true' : null },
    userContent(text, images, files),
  );
}

/**
 * A line of the app itself between the messages.
 * @param {HChild} text
 * @param {string | null} [tone] 'error', 'warning' or 'info'
 * @returns {HTMLDivElement}
 */
export function noteRow(text, tone) {
  return h(
    'div',
    { 'data-part': 'message', 'data-role': 'system' },
    h('div', { 'data-part': 'session-note', 'data-tone': tone ?? null, role: tone === 'error' ? 'alert' : null }, text),
  );
}

/**
 * @param {string} text
 * @returns {HTMLDetailsElement}
 */
function thinkingEl(text) {
  return h(
    'details',
    { 'data-part': 'thinking' },
    h('summary', {}, t('session.thinking')),
    h('div', { 'data-part': 'thinking-body' }, text),
  );
}

/**
 * The note where a conversation was compacted, with the summary an ezAI chat goes on from.
 * @param {Extract<MessagePart, { type: 'compaction' }>} p
 */
function compactionEl(p) {
  const head = [
    t(p.auto ? 'session.compaction.auto' : 'session.compaction.manual'),
    p.tokensBefore ? t('session.compaction.before', { tokens: fmtNumber(p.tokensBefore) }) : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return h(
    'div',
    { 'data-part': 'session-note', 'data-kind': 'compaction' },
    head,
    p.summary
      ? h(
          'details',
          { 'data-part': 'compaction-summary' },
          h('summary', {}, t('session.compaction.summary')),
          renderMarkdown(h('div', { 'data-part': 'md' }), p.summary),
        )
      : null,
  );
}

/** @typedef {ReturnType<typeof createLive>} LiveBubble */

/** @param {string} id */
export function createLive(id) {
  const bubble = h('div', { 'data-part': 'message-assistant', 'data-streaming': 'true' });
  const wrap = h('div', { 'data-part': 'message', 'data-role': 'assistant', 'data-id': id }, bubble);
  let text = '';
  let think = '';
  /** @type {Element | null} */
  let thinkBody = null;
  /** @type {HTMLDivElement | null} */
  let textEl = null;
  let raf = 0;
  let shown = 0;
  /** Runs after every repaint of the text. @type {(() => void) | null | undefined} */
  let notify = null;
  /** @type {(() => void) | null} */
  let onDone = null;
  let draining = false;
  // reveals buffered text at a pace that follows the backlog, so bursts come in smoothly
  const step = () => {
    raf = 0;
    if (thinkBody) thinkBody.textContent = think;
    if (textEl) {
      const backlog = text.length - shown;
      if (backlog > 0) {
        shown = Math.min(text.length, shown + Math.max(draining ? 12 : 2, Math.ceil(backlog * (draining ? 0.35 : 0.1))));
        // never cut a surrogate pair in half
        const c = text.charCodeAt(shown - 1);
        if (shown < text.length && c >= 0xd800 && c <= 0xdbff) shown++;
        renderMarkdown(textEl, text.slice(0, shown), false);
        notify?.();
      }
    }
    if (shown < text.length) raf = requestAnimationFrame(step);
    else if (onDone) {
      const f = onDone;
      onDone = null;
      f();
    }
  };
  const kick = () => {
    if (!raf) raf = requestAnimationFrame(step);
  };
  return {
    id,
    wrap,
    /**
     * @param {'text' | 'thinking'} part
     * @param {string} chunk
     * @param {() => void} [onChange] runs whenever more text is shown
     * @param {boolean} [atOnce] text that was written before this view came, shown without the pacing
     */
    push(part, chunk, onChange, atOnce = false) {
      notify = onChange;
      if (part === 'thinking') {
        if (!chunk) return;
        if (!thinkBody) {
          const d = thinkingEl('');
          thinkBody = d.querySelector('[data-part="thinking-body"]');
          bubble.prepend(d);
        }
        think += chunk;
      } else {
        if (!textEl) {
          textEl = h('div', { 'data-part': 'md' });
          bubble.append(textEl);
        }
        text += chunk;
        if (atOnce) {
          shown = text.length;
          renderMarkdown(textEl, text, false);
          onChange?.();
        }
      }
      kick();
    },
    /**
     * Lets the buffered text run out fast, then calls cb.
     * @param {() => void} cb
     */
    drain(cb) {
      draining = true;
      if (shown >= text.length) {
        cb();
        return;
      }
      onDone = cb;
      kick();
    },
    dispose() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      onDone = null;
    },
  };
}

/**
 * The label over a user message that another session put in with its session tools; null on one the user typed.
 * @param {SessionMessage} msg
 * @returns {HTMLAnchorElement | null}
 */
export function fromLabel(msg) {
  if (msg.role !== 'user' || !msg.from) return null;
  return h(
    'a',
    { 'data-part': 'message-from', href: `#/s/${encodeURIComponent(msg.from.sid)}` },
    t('session.from', { title: msg.from.title }),
  );
}

/**
 * `toolUse` returns the card, or null when it is already shown; without `subPart`, subagent parts render like any other.
 * @param {SessionMessage} msg
 * @param {{ toolUse: (part: MessagePartOf<'tool_use'>) => HTMLElement | null, toolResult: (part: MessagePartOf<'tool_result'>) => void, subPart?: (part: MessagePart) => void }} handlers
 * @returns {HTMLElement[]}
 */
export function renderMessageNodes(msg, { toolUse, toolResult, subPart }) {
  /** @type {HTMLElement[]} */
  const nodes = [];
  /** @type {HTMLDivElement | null} */
  let bubble = null;
  const ensureBubble = () => {
    if (!bubble) {
      bubble = h('div', { 'data-part': 'message-assistant' });
      nodes.push(bubble);
    }
    return bubble;
  };
  const userImages = msg.role === 'user' ? (msg.parts ?? []).filter((p) => p.type === 'image') : [];
  const userFiles = msg.role === 'user' ? (msg.parts ?? []).filter((p) => p.type === 'file') : [];
  if (userImages.length || userFiles.length) {
    const txt = (msg.parts ?? [])
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('\n');
    nodes.push(userContent(txt, userImages, userFiles));
    return nodes;
  }
  for (const p of msg.parts ?? []) {
    if (p.parentToolUseId && subPart) {
      subPart(p);
      continue;
    }
    if (p.type === 'text') {
      if (msg.role === 'user') {
        nodes.push(h('div', { 'data-part': 'message-user' }, p.text));
        continue;
      }
      if (msg.role === 'system') {
        nodes.push(h('div', { 'data-part': 'session-note' }, p.text));
        continue;
      }
      ensureBubble().append(renderMarkdown(h('div', { 'data-part': 'md' }), p.text));
    } else if (p.type === 'thinking') {
      if (p.text?.trim()) ensureBubble().append(thinkingEl(p.text)); // empty when the API omits the thinking display
    } else if (p.type === 'tool_use') {
      bubble = null;
      const card = toolUse(p);
      if (card) nodes.push(card);
    } else if (p.type === 'tool_result') {
      bubble = null;
      toolResult(p);
    } else if (p.type === 'compaction') {
      bubble = null;
      nodes.push(compactionEl(p));
    }
  }
  return nodes;
}

/**
 * @param {SessionMessage} msg
 * @param {HChild} nodes
 * @returns {HTMLDivElement}
 */
export function messageWrap(msg, nodes) {
  return h('div', { 'data-part': 'message', 'data-role': msg.role, 'data-id': msg.id }, nodes);
}
