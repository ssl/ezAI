/** Tiny argv parser: `--flag`, `--key value`, `--key=value`; everything else is positional. */
export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | true>;
}

export function parseArgs(args: string[], valueFlags: string[] = []): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) break;
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if (eq >= 0) flags[key] = a.slice(eq + 1);
    else if (valueFlags.includes(key)) {
      const v = args[++i];
      if (v === undefined) throw new Error(`--${key} needs a value`);
      flags[key] = v;
    } else flags[key] = true;
  }
  return { positional, flags };
}
