// Stand-in for the daemon as the supervisor runs it. It does what the file `mode` in FAKE_DAEMON_DIR says, appends a line to `starts` at every
// start and one to `signals` for every SIGINT or SIGTERM it gets.
//   ok         listens, reports ready; GET /restart asks for a restart, /restart-supervisor too (supervisor code changed), /crash exits with 3,
//              /restart-stuck asks for a restart and then does not exit
//   deaf       like ok, but ignores SIGINT and SIGTERM
//   unhealthy  like ok, but /healthz answers 500
//   hang       never reports ready
//   anything else: exits with 1 before it is ready
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const dir = process.env.FAKE_DAEMON_DIR ?? '';
const mode = readFileSync(join(dir, 'mode'), 'utf8').trim();
appendFileSync(join(dir, 'starts'), `${mode}\n`);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    appendFileSync(join(dir, 'signals'), `${signal}\n`);
    if (mode !== 'deaf') process.exit(0);
  });

if (mode === 'hang') setInterval(() => {}, 1000);
else if (mode !== 'ok' && mode !== 'unhealthy' && mode !== 'deaf') process.exit(1);
else {
  const server = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.statusCode = mode === 'unhealthy' ? 500 : 200;
      res.end(JSON.stringify({ ok: mode !== 'unhealthy' }));
      return;
    }
    res.end('{}');
    if (req.url === '/crash') process.exit(3);
    if (req.url === '/restart-stuck') process.send?.({ t: 'restart' });
    if (req.url === '/restart' || req.url === '/restart-supervisor') {
      // exit only once the message is on its way
      process.send?.({ t: 'restart', supervisor: req.url === '/restart-supervisor' }, () => process.exit(0));
    }
  });
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : 0;
    // the test reads the port from here; written before ready so it is there once the supervisor acts on ready
    writeFileSync(join(dir, 'port'), String(port));
    process.send?.({ t: 'ready', rev: null, healthUrl: `http://127.0.0.1:${port}/healthz` });
  });
}
