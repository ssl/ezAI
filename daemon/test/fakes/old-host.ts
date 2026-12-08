// A session host of a protocol version this daemon does not speak: it answers `hello` in its own version, says it is mid-turn, and stops when told to.
import { rmSync } from 'node:fs';
import { createServer } from 'node:net';

const socket = process.argv[process.argv.indexOf('--socket') + 1] ?? '';
const stop = () => {
  rmSync(socket, { force: true });
  process.exit(0);
};
const server = createServer((conn) => {
  let buffer = '';
  conn.setEncoding('utf8');
  conn.on('error', () => {});
  conn.on('data', (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const frame: unknown = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const t = typeof frame === 'object' && frame !== null && 't' in frame ? frame.t : null;
      if (t === 'hello')
        conn.write(`${JSON.stringify({ t: 'hello.ok', proto: 0, hostId: 'old-host', pid: process.pid, turnOpen: true })}\n`);
      if (t === 'shutdown') stop();
    }
  });
});
process.on('SIGTERM', stop);
server.listen(socket, () => process.send?.('ready'));
