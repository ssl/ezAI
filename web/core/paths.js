// Tells a file path from other short text, so paths in an answer can open in the side pane.

const FILE_EXT =
  /\.(html?|svg|pdf|png|jpe?g|gif|webp|md|txt|json|jsx?|mjs|cjs|tsx?|css|scss|py|sh|ya?ml|toml|csv|xml|rs|go|rb|php|java|swift|sql|log)$/i;

/**
 * decodeURIComponent that returns the input when it is not valid percent-encoding ("50%_done.md").
 * @param {string} s
 * @returns {string}
 */
export function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * A file path such as "docs/a.html", "~/x/y.css:12" or "/abs/file.json"; else null.
 * @param {string} s
 * @returns {string | null}
 */
export function pathLike(s) {
  const t = s.trim().replace(/:\d+(?::\d+)?$/, '');
  if (!t || t.length > 300 || /\s|[<>|*?"]/.test(t) || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return null;
  return FILE_EXT.test(t) ? t : null;
}

/**
 * Where a path written in a file points: relative to the folder of that file, with "." and ".." taken out.
 * @param {string} from absolute path of the file the path was written in
 * @param {string} path
 * @returns {string}
 */
export function resolveFrom(from, path) {
  if (path.startsWith('~/')) return path;
  const parts = path.startsWith('/') ? [] : from.split('/').slice(0, -1).filter(Boolean);
  for (const part of path.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return `/${parts.join('/')}`;
}
