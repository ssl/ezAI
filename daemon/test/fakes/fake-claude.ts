// Stand-in for the `claude` executable (EZAI_CLAUDE_BIN). It only knows `--version` and `setup-token`; sessions run on ./fake-runtime.ts.
if (process.argv.includes('--version')) {
  console.log('0.0.0-fake (Claude Code)');
  process.exit(0);
}

process.stdout.write("\x1b[1mWelcome\x1b[0m\r\nBrowser didn't open? Use the url below to sign in\r\n\r\n");
process.stdout.write('https://claude.com/cai/oauth/authorize?code=true&scope=user%3Ainference&state=fake\r\n\r\n');
process.stdout.write('Paste\x1b[1Ccode\x1b[1Chere\x1b[1Cif\x1b[1Cprompted > ');
process.stdin.setRawMode?.(true);
let line = '';
process.stdin.on('data', (d) => {
  line += d.toString();
  if (!line.includes('\r') && !line.includes('\n')) return;
  if (line.trim().startsWith('wrong')) {
    process.stdout.write('\r\nOAuth error: Invalid code\r\nPress Enter to retry');
    return;
  }
  process.stdout.write(`\r\nYour token:\r\n\r\nsk-ant-oat01-${'FAKE'.repeat(20)}\r\n`, () => process.exit(0));
});

export {};
