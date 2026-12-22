// Stands in for the live dictation helper binary: speaks the helper's line protocol without Apple's recogniser. Every
// 3200 bytes on stdin are one more word, SIGUSR1 finishes the sentence, `--locale xx-FAIL` fails like an unknown language.
const locale = process.argv[process.argv.indexOf('--locale') + 1] ?? '';
const emit = (o: object) => process.stdout.write(`${JSON.stringify(o)}\n`);
if (locale.endsWith('FAIL')) {
  emit({ type: 'error', message: `unsupported locale ${locale}` });
  process.exit(1);
}
let bytes = 0;
let words = 0;
const text = () => Array.from({ length: words }, (_, i) => `word${i + 1}`).join(' ');
process.on('SIGUSR1', () => {
  if (words) emit({ type: 'final', text: text() });
  bytes = 0;
  words = 0;
  emit({ type: 'flushed' });
});
process.stdin.on('data', (d: Buffer) => {
  bytes += d.length;
  const now = Math.floor(bytes / 3200);
  if (now > words) {
    words = now;
    emit({ type: 'volatile', text: text() });
  }
});
process.stdin.on('end', () => {
  if (words) emit({ type: 'final', text: text() });
  emit({ type: 'end' });
  process.exit(0);
});
emit({ type: 'ready', locale });
