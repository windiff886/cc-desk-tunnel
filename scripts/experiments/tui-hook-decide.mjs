// Fixture only: consume one hook input, then emit a predetermined synthetic answer.
import { appendFileSync } from 'node:fs';

const [path, ms, encoded] = process.argv.slice(2);
const output = JSON.parse(encoded);
function log(event, fields = {}) {
  appendFileSync(path, JSON.stringify({ at: Date.now(), pid: process.pid, event, ...fields }) + '\n');
}
log('start', { parent: process.ppid, delayMs: ms === 'never' ? null : Number(ms) });
for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    log('signal', { signal });
    process.kill(process.pid, signal); // Restore normal termination after recording the signal.
  });
}
process.on('exit', (code) => log('exit', { code }));
process.stdout.on('error', (error) => log('stdout-error', { code: error.code, message: error.message }));
process.stdin.setEncoding('utf8');
let raw = '';
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  log('stdin-end', { raw, input: JSON.parse(raw) });
  if (ms === 'never') {
    // The hook is still waiting after stdin EOF; only CLI timeout or cleanup can end it.
    setInterval(() => {}, 60_000);
  } else {
    setTimeout(() => {
      if (output === null) return;
      log('output-attempt', { output });
      process.stdout.write(JSON.stringify(output), () => log('stdout-flushed'));
    }, Number(ms));
  }
});
process.stdin.on('close', () => log('stdin-close'));
