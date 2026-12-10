#!/usr/bin/env node
// An interactive fixture: record Enter separately from the displayed paste, hooks and JSONL.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const sessionId = flag(args.includes('--resume') ? '--resume' : '--session-id');
const home = dirname(dirname(flag('--settings')));
const log = join(home, 'terminal.log');
const trace = join(home, 'terminal-trace.log');
const hooks = flag('--settings').replace(/\.json$/, '.hooks');
const transcript = join(
  process.env.CLAUDE_CONFIG_DIR,
  'projects',
  process.cwd().replace(/[^a-zA-Z0-9-]/g, '-'),
  sessionId + '.jsonl',
);
mkdirSync(dirname(transcript), { recursive: true });
const mode = join(home, 'terminal-mode');
const start = existsSync(mode) ? readFileSync(mode, 'utf8') : '';
const out = (s) => process.stdout.write(s);
const osc = (state, more = '') => out(`\x1b]7501;app=claude-code:state=${state}${more}\x07`);
const hook = (name, details = {}) =>
  appendFileSync(
    hooks,
    JSON.stringify({
      hook_event_name: name,
      transcript_path: transcript,
      session_id: sessionId,
      ...details,
    }) + '\n',
  );
let parentUuid = null;
let screen = start === 'trust' ? 'trust' : 'prompt';
let input = '';
function entry(type, message, extra = {}) {
  const uuid = randomUUID();
  appendFileSync(
    transcript,
    JSON.stringify({
      type,
      uuid,
      parentUuid,
      sessionId,
      message,
      timestamp: new Date().toISOString(),
      ...extra,
    }) + '\n',
  );
  parentUuid = uuid;
}
function draw() {
  const rule = '─'.repeat(Math.min(50, process.stdout.columns || 80));
  out('\x1b[2J\x1b[H');
  if (screen !== 'prompt') {
    out(
      {
        trust: 'Trust this workspace? [y/n]',
        ambush: 'Approve? Enter to confirm',
        permission: 'Allow tool? [y/n]',
        working: 'working',
      }[screen],
    );
    return;
  }
  const lines = input.split('\n');
  const width = [...lines.at(-1)].length + 3;
  out(
    rule +
      '\r\n❯ ' +
      lines.join('\r\n  ') +
      '\r\n' +
      rule +
      '\r\n  ⏸ manual mode on' +
      `\x1b[${lines.length + 1};${width}H`,
  );
}
function free(state = 'idle') {
  input = '';
  screen = 'prompt';
  draw();
  osc(state);
}
function answer(text = 'fixture answer') {
  hook('Stop');
  // The production tail wait has to see the late final entry before reporting completion.
  setTimeout(() => {
    entry('assistant', {
      id: randomUUID(),
      model: 'fixture',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
    });
    free('done');
    appendFileSync(trace, `TAIL ${text}\n`);
  }, 35);
}
function submit() {
  if (screen !== 'prompt') {
    appendFileSync(trace, `ENTER_ON_${screen}\n`);
    return;
  }
  const text = input;
  input = '';
  appendFileSync(log, text + '\n');
  appendFileSync(trace, `SUBMIT ${text}\n`);
  if (text === 'noack') return free();
  hook('UserPromptSubmit', { prompt: text });
  entry('user', { role: 'user', content: text });
  screen = 'working';
  draw();
  osc('working');
  if (text === 'hold') return;
  if (text === 'permission') {
    screen = 'permission';
    hook('PermissionRequest', { tool_name: 'Bash' });
    osc('blocked', ':kind=permission');
    draw();
    return;
  }
  if (text === 'background') osc('working', ':id=task');
  if (text === 'background-wake') {
    hook('PreToolUse', { tool_name: 'Bash', tool_use_id: 'tool-task' });
    hook('PostToolUse', {
      tool_name: 'Bash',
      tool_use_id: 'tool-task',
      tool_response: { backgroundTaskId: 'wake' },
    });
    osc('working', ':id=wake');
    const timer = setInterval(() => {
      if (!existsSync(join(home, 'terminal-wake'))) return;
      clearInterval(timer);
      entry(
        'user',
        {
          role: 'user',
          content:
            '<task-notification><task-id>wake</task-id><status>completed</status></task-notification>',
        },
        { origin: { kind: 'task-notification' } },
      );
      osc('done', ':id=wake');
      // The task is already complete; the main loop has not answered its notification yet.
      setTimeout(() => {
        screen = 'working';
        draw();
        osc('working');
        answer('woken answer');
      }, 350);
    }, 25);
  }
  if (text === 'api-error') {
    hook('StopFailure', { error: 'authentication_failed' });
    entry('assistant', {
      id: randomUUID(),
      model: '<synthetic>',
      content: [{ type: 'text', text: 'fixture error' }],
      stop_reason: 'end_turn',
    });
    free('error');
    setTimeout(() => osc('idle'), 100);
    return;
  }
  answer();
}
appendFileSync(
  trace,
  `START ${sessionId} ${args[0]} mode=${args[args.indexOf('--permission-mode') + 1]}\n`,
);
out('\x1b[?2004h');
if (screen === 'prompt') hook('SessionStart');
if (start === 'slow') setTimeout(() => free(), 100);
else {
  draw();
  osc('idle');
}
process.stdout.on('resize', draw);
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (data) => {
  if (data === '\x1b[I' || data === '\x1b[O') return;
  if (screen === 'trust' && data === 'y') {
    hook('SessionStart');
    free();
    return;
  }
  if (screen === 'permission' && /^[yn]$/.test(data)) {
    screen = 'working';
    osc('working');
    return answer();
  }
  if (screen === 'working' && data === '\x1b') {
    entry('user', { role: 'user', content: '[Request interrupted by user]' }, { isMeta: true });
    return free();
  }
  if (data === '\r') return submit();
  if (data === '\x15') return free(); // a human clears text left in the prompt
  if (screen !== 'prompt') return;
  if (data === '\x1b]7501;?\x1b\\') return;
  input += data.replace(/^\x1b\[200~/, '').replace(/\x1b\[201~$/, '');
  if (input === 'ambush') screen = 'ambush';
  draw();
});
