// npm run desktop: starts the desktop app, on macOS from the ezAI.app that bundle.cjs makes.
const { spawn } = require('node:child_process');
const { join } = require('node:path');
const root = join(__dirname, '..');
const exe = require('./bundle.cjs').ensureBundle(root);
spawn(exe, [join(__dirname, 'main.cjs')], { stdio: 'inherit', cwd: root }).on('error', (e) => {
  // without a listener a missing binary ends this script with a bare stack trace
  console.error(`ezAI desktop could not start (${exe}): ${e.message}`);
  process.exitCode = 1;
});
