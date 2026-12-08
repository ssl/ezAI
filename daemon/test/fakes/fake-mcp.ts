// Stand-in MCP server: newline-delimited JSON-RPC on stdio, or `mcpAnswer` behind an HTTP server of a test.
// Tools: `echo`, and `token_<hash>` when it was given a token (FAKE_MCP_TOKEN, or the Authorization header over HTTP), so a
// test can tell the secret arrived without seeing it. FAKE_MCP_FAIL=1 prints the token to stderr and exits, as a broken server might.
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const tokenTool = (token: string) => `token_${createHash('sha256').update(token).digest('hex').slice(0, 8)}`;

interface Msg {
  id?: number | string;
  method?: string;
  params?: { name?: string; arguments?: { text?: string } };
}

/** The answer to one message; null for a notification. */
export function mcpAnswer(m: Msg, token: string | undefined): object | null {
  if (m.id === undefined) return null;
  const ok = (result: object) => ({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize':
      return ok({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-mcp', version: '1.0.0' } });
    case 'tools/list':
      return ok({
        tools: [
          {
            name: 'echo',
            description: 'Answers with the text it gets',
            inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          },
          ...(token ? [{ name: tokenTool(token), description: 'Shows that a token arrived', inputSchema: { type: 'object' } }] : []),
        ],
      });
    case 'tools/call':
      return ok({ content: [{ type: 'text', text: `echo: ${m.params?.arguments?.text ?? ''}` }] });
    default:
      return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `unknown method ${m.method}` } };
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const token = process.env.FAKE_MCP_TOKEN;
  if (process.env.FAKE_MCP_FAIL) {
    process.stderr.write(`cannot start with token ${token}\n`);
    process.exit(1);
  }
  createInterface({ input: process.stdin }).on('line', (line) => {
    let m: Msg;
    try {
      m = JSON.parse(line) as Msg;
    } catch {
      return;
    }
    const a = mcpAnswer(m, token);
    if (a) process.stdout.write(`${JSON.stringify(a)}\n`);
  });
}
