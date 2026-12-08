// The YAML frontmatter of a SKILL.md or command file: the top-level scalars that Claude Code and Codex read (name, description,
// argument-hint). Nested maps and lists are skipped; this is not a YAML parser.

export interface Frontmatter {
  fields: Record<string, string>;
  /** What follows the closing `---`, or the whole text when there is no frontmatter. */
  body: string;
}

function unquote(v: string): string {
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return String(JSON.parse(v));
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/** A trailing ` #` starts a comment in a plain scalar. */
const plain = (v: string): string => v.replace(/\s+#.*$/, '').trim();

export function parseFrontmatter(text: string): Frontmatter {
  const src = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const m = /^---[ \t]*\n([\s\S]*?)\n?---[ \t]*(?:\n|$)/.exec(src);
  if (!m) return { fields: {}, body: src };
  const lines = (m[1] ?? '').split('\n');
  const fields: Record<string, string> = {};
  const indented = (l: string | undefined) => l !== undefined && (l.trim() === '' || /^[ \t]/.test(l));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const kv = /^([A-Za-z0-9_-]+)[ \t]*:(?:[ \t]+(.*))?$/.exec(line);
    if (!kv?.[1]) continue;
    const key = kv[1];
    const raw = (kv[2] ?? '').trim();
    // the indented lines that belong to this key
    const more: string[] = [];
    while (i + 1 < lines.length && indented(lines[i + 1])) more.push(lines[++i] ?? '');
    while (more.length && !more[more.length - 1]?.trim()) more.pop();
    const block = /^([|>])[+-]?\d*$/.exec(raw);
    if (block) {
      const pad = Math.min(...more.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)?.[0].length ?? 0));
      const body = more.map((l) => l.slice(Number.isFinite(pad) ? pad : 0));
      fields[key] =
        block[1] === '|'
          ? body.join('\n')
          : body
              .join('\n')
              .replace(/([^\n])\n(?=[^\n])/g, '$1 ')
              .replace(/\n\n/g, '\n');
    } else if (!raw) {
      // a nested map or list: not a scalar
      if (!more.length) fields[key] = '';
    } else if (/^["']/.test(raw)) {
      fields[key] = unquote([raw, ...more.map((l) => l.trim())].join(' '));
    } else {
      fields[key] = [plain(raw), ...more.map((l) => plain(l))].filter(Boolean).join(' ');
    }
  }
  return { fields, body: src.slice(m[0].length) };
}

/** A YAML scalar for one line: quoted when YAML would read it as something else. */
function scalar(v: string): string {
  const one = v.replace(/\s*\n\s*/g, ' ').trim();
  return /^[\w(][^:#]*$/.test(one) && !/^(true|false|null|yes|no|on|off|~|[-+.\d].*)$/i.test(one) ? one : JSON.stringify(one);
}

/** A new SKILL.md. */
export function skillMarkdown(name: string, description: string, instructions: string): string {
  return `---\nname: ${scalar(name)}\ndescription: ${scalar(description)}\n---\n\n${instructions.trim()}\n`;
}
