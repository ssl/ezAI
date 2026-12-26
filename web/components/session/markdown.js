// Renders markdown to sanitized DOM with highlighted code blocks and copy buttons.

import hljs from '@highlightjs/cdn-assets/es/highlight.min.js';
import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import { copyButton } from '../../core/copy.js';
import { pathLike, safeDecode } from '../../core/paths.js';
import { h } from '../../core/ui.js';

const md = new Marked({ gfm: true, breaks: false });
// GFM's single-tilde strikethrough mangles approximate numbers ("~1 GB … ~2 GB"), so only ~~double~~ tildes strike through.
/**
 * @typedef {{ raw: string, tokens: object[] }} DelToken
 * @typedef {{ parser: { parseInline(tokens: object[]): string } }} MarkedRenderer
 */
md.use({
  renderer: {
    /**
     * @this {MarkedRenderer}
     * @param {DelToken} token
     * @returns {string}
     */
    del(token) {
      const inner = this.parser.parseInline(token.tokens);
      return token.raw.startsWith('~~') ? `<del>${inner}</del>` : `~${inner}~`;
    },
  },
});

// A streaming reply re-renders every frame; finished blocks keep the same text, so their highlighting is cached.
const HIGHLIGHT_CACHE_MAX = 128;
/** `${lang}\n${text}` → highlighted HTML, least recently used first. @type {Map<string, string>} */
const highlighted = new Map();

/**
 * Uncached, for text that changes on every call; null when the language is unknown or highlight.js gives up.
 * @param {string} text
 * @param {string | null} lang
 * @returns {string | null}
 */
export function highlightOnce(text, lang) {
  if (!lang || !hljs.getLanguage(lang)) return null;
  try {
    return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
  } catch {
    return null;
  }
}

/**
 * @param {string} text
 * @param {string} lang
 * @returns {string | null} null when the language is unknown or highlight.js gives up
 */
export function highlightCode(text, lang) {
  if (!lang || !hljs.getLanguage(lang)) return null;
  const key = `${lang}\n${text}`;
  let html = highlighted.get(key);
  if (html === undefined) {
    const fresh = highlightOnce(text, lang);
    if (fresh === null) return null;
    html = fresh;
    const oldest = highlighted.size >= HIGHLIGHT_CACHE_MAX ? highlighted.keys().next() : null;
    if (oldest && !oldest.done) highlighted.delete(oldest.value);
  } else highlighted.delete(key); // back in at the end: a block in use is never the oldest
  highlighted.set(key, html);
  return html;
}

/**
 * The local file a link points at, or null for a link to the web or within the page.
 * @param {string} href
 * @returns {string | null}
 */
export function localLinkPath(href) {
  const local = !/^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(href) || /^file:\/\//i.test(href);
  // model output is not always valid percent-encoding ("50%_done.md"): such a link is taken as written
  return local ? pathLike(safeDecode(href.replace(/^file:\/\//i, '')).replace(/#.*$/s, '')) : null;
}

/** @param {ParentNode} root */
function enhance(root) {
  for (const pre of [...root.querySelectorAll('pre')]) {
    const code = pre.querySelector('code');
    const text = (code ?? pre).textContent ?? '';
    const lang = /language-([\w+#.-]+)/.exec(code?.className ?? '')?.[1] ?? '';
    const html = code ? highlightCode(text, lang) : null;
    if (code && html !== null) {
      code.innerHTML = html;
      code.classList.add('hljs');
    }
    const wrap = h(
      'div',
      { 'data-part': 'code-block' },
      h(
        'div',
        { 'data-part': 'code-head' },
        h('span', { class: 'ez-faint' }, lang),
        copyButton({ text, variant: 'ghost', part: 'copy-button' }),
      ),
    );
    pre.replaceWith(wrap);
    wrap.append(pre);
  }
  for (const tbl of [...root.querySelectorAll('table')]) {
    const wrap = h('div', { 'data-part': 'md-table' });
    tbl.replaceWith(wrap);
    wrap.append(tbl);
  }
  for (const c of root.querySelectorAll('code')) {
    if (c.closest('pre, a')) continue;
    const p = pathLike(c.textContent ?? '');
    if (p) {
      c.dataset.file = p;
      c.tabIndex = 0;
      c.setAttribute('role', 'link');
    }
  }
  for (const a of /** @type {NodeListOf<HTMLAnchorElement>} */ (root.querySelectorAll('a[href]'))) {
    const p = localLinkPath(a.getAttribute('href') ?? '');
    if (p) {
      a.dataset.file = p;
      a.setAttribute('href', '#');
      a.removeAttribute('target');
      continue;
    }
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  }
}

/** @param {string} text */
function cleanHtml(text) {
  let html = '';
  try {
    html = md.parse(text, { async: false });
  } catch {
    html = '';
  }
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'],
    // a reply may not restyle the app, take an app element's id, or carry the data attributes the app acts on
    FORBID_ATTR: ['style', 'id'],
    ALLOW_DATA_ATTR: false,
  });
}

/** Parsing and sanitizing is most of the work of drawing a conversation, and a message never changes: its HTML is kept for the next time. */
const HTML_CACHE_CHARS = 4_000_000;
/** Text → sanitized HTML, least recently used first. @type {Map<string, string>} */
const htmlOf = new Map();
let htmlChars = 0;
/** @param {string} text */
function kept(text) {
  let html = htmlOf.get(text);
  if (html === undefined) {
    html = cleanHtml(text);
    htmlChars += text.length + html.length;
  } else htmlOf.delete(text);
  htmlOf.set(text, html);
  for (const [t, x] of htmlOf) {
    if (htmlChars <= HTML_CACHE_CHARS) break;
    htmlOf.delete(t);
    htmlChars -= t.length + x.length;
  }
  return html;
}

/**
 * @template {HTMLElement} El
 * @param {El} el
 * @param {string | null | undefined} text
 * @param {boolean} [keep] false for text that is still being written
 * @returns {El}
 */
export function renderMarkdown(el, text, keep = true) {
  const clean = keep ? kept(text ?? '') : cleanHtml(text ?? '');
  const tpl = document.createElement('template');
  tpl.innerHTML = clean;
  if (!clean && text) tpl.content.append(document.createTextNode(text));
  enhance(tpl.content);
  el.replaceChildren(tpl.content);
  return el;
}
