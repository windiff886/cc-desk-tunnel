import { appendFileSync, readFileSync } from 'node:fs';
const [mode, delay] = process.argv.slice(2);
const input = readFileSync(0, 'utf8');
const log = (s) => appendFileSync('/tmp/decide.log', `${new Date().toISOString()} ${mode} ${s}\n`);
log('IN ' + input.slice(0, 600));
setTimeout(
  () => {
    const decision =
      mode === 'allow'
        ? { behavior: 'allow' }
        : mode === 'deny'
          ? { behavior: 'deny', message: 'Denied in the GUI' }
          : undefined;
    if (decision)
      process.stdout.write(
        JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }),
      );
    log('OUT ' + JSON.stringify(decision ?? null));
  },
  Number(delay) || 0,
);
