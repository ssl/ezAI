// Text logic of the file editor: language lookup, draw mode, Tab and Enter.

/** Up to this size the colours follow every keystroke; above it they wait for a pause in typing. */
export const LIVE_MAX_CHARS = 20_000;
/** Above either of these a file gets a plain text box: laying out that much text twice would lag. */
export const RICH_MAX_CHARS = 400_000;
export const RICH_MAX_LINES = 10_000;

/** Only the languages bundled in the highlight.js build the web app loads. */
const BY_EXT = new Map(
  Object.entries({
    sh: 'bash',
    bash: 'bash',
    zsh: 'bash',
    c: 'c',
    h: 'c',
    cc: 'cpp',
    cpp: 'cpp',
    hpp: 'cpp',
    cs: 'csharp',
    css: 'css',
    diff: 'diff',
    patch: 'diff',
    go: 'go',
    graphql: 'graphql',
    gql: 'graphql',
    ini: 'ini',
    toml: 'ini',
    conf: 'ini',
    java: 'java',
    js: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    jsx: 'javascript',
    json: 'json',
    jsonc: 'json',
    kt: 'kotlin',
    less: 'less',
    lua: 'lua',
    mk: 'makefile',
    md: 'markdown',
    markdown: 'markdown',
    m: 'objectivec',
    pl: 'perl',
    php: 'php',
    py: 'python',
    r: 'r',
    rb: 'ruby',
    rs: 'rust',
    scss: 'scss',
    sql: 'sql',
    swift: 'swift',
    ts: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    tsx: 'typescript',
    vb: 'vbnet',
    wat: 'wasm',
    html: 'xml',
    htm: 'xml',
    xml: 'xml',
    svg: 'xml',
    plist: 'xml',
    yaml: 'yaml',
    yml: 'yaml',
  }),
);

/**
 * The highlight.js language of a file; null when it is shown as plain text.
 * @param {string} name
 * @returns {string | null}
 */
export function languageFor(name) {
  const base = name.split('/').pop() ?? '';
  if (/^(GNU)?makefile$/i.test(base)) return 'makefile';
  const dot = base.lastIndexOf('.');
  if (dot < 0) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return BY_EXT.get(ext) ?? null;
}

/**
 * The size of a text as an editor lays it out.
 * @param {string} text
 * @param {number} [tabSize]
 * @returns {{ lines: number, cols: number }} `cols` is an upper bound: a wide character counts as two cells
 */
export function measure(text, tabSize = 2) {
  let lines = 1;
  let cols = 0;
  let col = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 10) {
      lines += 1;
      if (col > cols) cols = col;
      col = 0;
    } else if (c === 9) col += tabSize;
    else col += c >= 0x1100 ? 2 : 1;
  }
  return { lines, cols: Math.max(cols, col) };
}

/**
 * `plain` is a bare text box, `text` has line numbers only, `live` colours on every keystroke, `lazy` once typing pauses.
 * @param {number} chars
 * @param {number} lines
 * @param {boolean} hasLanguage
 * @returns {'plain' | 'text' | 'live' | 'lazy'}
 */
export function drawMode(chars, lines, hasLanguage) {
  if (chars > RICH_MAX_CHARS || lines > RICH_MAX_LINES) return 'plain';
  if (!hasLanguage) return 'text';
  return chars <= LIVE_MAX_CHARS ? 'live' : 'lazy';
}

/**
 * The gutter text: "1\n2\n3".
 * @param {number} lines
 */
export function lineNumbers(lines) {
  let out = '1';
  for (let n = 2; n <= lines; n += 1) out += `\n${n}`;
  return out;
}

/**
 * A tab when the file indents with tabs, else two or four spaces as the file does.
 * @param {string} text
 */
export function indentUnit(text) {
  const first = /^([ \t]+)\S/m.exec(text)?.[1];
  if (first?.startsWith('\t')) return '\t';
  return first?.length === 4 ? '    ' : '  ';
}

/**
 * Replace `from..to` with `text`, then select `start..end`.
 * @typedef {{ from: number, to: number, text: string, start: number, end: number }} TextEdit
 */

/**
 * Within one line the indent is typed in; a selection over several lines moves those lines. Shift+Tab always moves lines out.
 * @param {string} value
 * @param {number} start
 * @param {number} end
 * @param {boolean} outdent
 * @param {string} unit
 * @returns {TextEdit | null} null when nothing changes
 */
export function tabEdit(value, start, end, outdent, unit) {
  const multi = value.slice(start, end).includes('\n');
  if (!outdent && !multi) return { from: start, to: end, text: unit, start: start + unit.length, end: start + unit.length };
  const from = value.lastIndexOf('\n', start - 1) + 1;
  // a selection that ends at the very start of a line does not include that line
  const last = multi && value[end - 1] === '\n' ? end - 1 : end;
  const nl = value.indexOf('\n', last);
  const to = nl < 0 ? value.length : nl;
  let firstDelta = 0;
  const lines = value
    .slice(from, to)
    .split('\n')
    .map((line, i) => {
      let next = line;
      if (!outdent) next = line ? unit + line : line;
      else if (line.startsWith('\t')) next = line.slice(1);
      else next = line.slice(Math.min(unit === '\t' ? 2 : unit.length, /^ */.exec(line)?.[0].length ?? 0));
      if (i === 0) firstDelta = next.length - line.length;
      return next;
    });
  const text = lines.join('\n');
  const delta = text.length - (to - from);
  if (!delta) return null;
  // a selection that starts at the very start of a line keeps the added indent inside it
  const newStart = start === from && !outdent ? from : Math.max(from, start + firstDelta);
  return { from, to, text, start: newStart, end: Math.max(from, end + delta) };
}

/**
 * A new line that starts with the indent of the line it leaves.
 * @param {string} value
 * @param {number} pos
 */
export function newlineIndent(value, pos) {
  const lineStart = value.lastIndexOf('\n', pos - 1) + 1;
  const indent = /^[ \t]*/.exec(value.slice(lineStart, pos))?.[0] ?? '';
  return `\n${indent}`;
}
