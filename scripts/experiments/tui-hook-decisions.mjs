#!/usr/bin/env node
// Linux, interactive PTY, local fixtures only. See --help for the loopback-only invocation.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { networkInterfaces } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { spawn } from 'node-pty';
import headless from '@xterm/headless';

const { values } = parseArgs({ options: {
  cli: { type: 'string' },
  out: { type: 'string' },
  case: { type: 'string', multiple: true },
  jobs: { type: 'string', default: '2' },
  help: { type: 'boolean' },
} });
if (values.help || !values.cli || !values.out) {
  console.log(`Usage:
  unshare -Urn bash -c 'ip link set lo up && export PATH="$HOME/.local/opt/node24/bin:$PATH" && exec node scripts/experiments/tui-hook-decisions.mjs --cli "$1" --out "$2"' _ /path/to/claude .local/hook-exp/VERSION
Options: --case NAME (repeat to select cases), --jobs N (default 2). Requires strace for race/timeout evidence.`);
  process.exit(values.help ? 0 : 2);
}
if (process.platform !== 'linux' ||
    Object.keys(networkInterfaces()).some((name) => name !== 'lo') ||
    !networkInterfaces().lo?.some((iface) => iface.address === '127.0.0.1'))
  throw Error('Run in a network namespace with only loopback, as shown in --help.');
const dir = resolve(values.out);
const jobs = Number(values.jobs);
if (!Number.isSafeInteger(jobs) || jobs < 1) throw Error('--jobs must be a positive integer');
const cli = resolve(values.cli);
const hook = fileURLToPath(new URL('tui-hook-decide.mjs', import.meta.url));
const mcp = fileURLToPath(new URL('tui-hook-elicitation-mcp.mjs', import.meta.url));
const key = 'ccdt-loopback-fixture-no-real-key';
const hold = 5_200;
const denyMessage = 'CCDT fixture denied by hook; no operation performed.';
const command = 'touch ./ccdt-hook-fixture';
const planText = '# CCDT plan fixture\nOnly create an empty fixture file in the temporary workspace.';
const planInput = { plan: planText, allowedPrompts: [{ tool: 'Bash', prompt: 'create an empty fixture file' }] };
const color = {
  question: 'Which test color?', header: 'Color', multiSelect: false,
  options: [
    { label: 'Blue', description: 'First fixture choice' },
    { label: 'Green', description: 'Second fixture choice' },
  ],
};
const shapes = {
  question: 'Which test shapes?', header: 'Shapes', multiSelect: true,
  options: [
    { label: 'Circle', description: 'A round fixture shape' },
    { label: 'Square', description: 'A four-sided fixture shape' },
    { label: 'Triangle', description: 'A three-sided fixture shape' },
  ],
};
const single = { questions: [color] };
const multi = { questions: [color, shapes] };
const answers = { [color.question]: 'Green', [shapes.question]: 'Circle, Triangle' };
const fullAnswer = (input) => ({
  ...input, answers: Object.fromEntries(input.questions.map(({ question }) => [question, answers[question]])),
});
const hookOutput = (hookEventName, payload) => ({ hookSpecificOutput: { hookEventName, ...payload } });
const allow = (extra = {}) => ({ decision: { behavior: 'allow', ...extra } });
const deny = { decision: { behavior: 'deny', message: denyMessage } };
const formAccept = { action: 'accept', content: { label: 'from-hook', flag: true } };
const byKind = {
  bash: { tool: 'Bash', input: { command, description: 'Create an empty fixture file' }, event: 'PermissionRequest' },
  plan: { tool: 'ExitPlanMode', input: planInput, event: 'PermissionRequest' },
  question: { tool: 'AskUserQuestion', input: single, event: 'PermissionRequest' },
  mcp: { tool: 'mcp__hookfixture__form', input: {}, event: 'Elicitation' },
};
const cases = [];
function scenario(kind, suffix, payload, options = {}) {
  cases.push({
    name: `${kind}-${suffix}`, kind, ...byKind[kind], payload, wait: hold, ...options,
  });
}
scenario('bash', 'allow', allow());
scenario('bash', 'deny', deny);
scenario('bash', 'terminal-first', deny, { manual: true });
scenario('bash', 'timeout', null, { timeout: 2 });
scenario('plan', 'allow', allow());
const planModeUpdate = allow({
  updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
});
scenario('plan', 'set-mode', planModeUpdate);
scenario('plan', 'allow-fast', allow(), { wait: 0, supplemental: true });
scenario('plan', 'set-mode-fast', planModeUpdate, { wait: 0, supplemental: true });
scenario('plan', 'pre-allow', { permissionDecision: 'allow' }, { event: 'PreToolUse', supplemental: true });
scenario('plan', 'deny', deny);
scenario('plan', 'terminal-first', deny, { manual: true });
scenario('plan', 'timeout', null, { timeout: 2 });
scenario('question', 'allow', allow({ updatedInput: fullAnswer(single) }));
scenario('question', 'multi', allow({ updatedInput: fullAnswer(multi) }), { input: multi });
scenario('question', 'pre-multi', {
  permissionDecision: 'allow', updatedInput: fullAnswer(multi),
}, { input: multi, event: 'PreToolUse', fallbackOnly: true });
scenario('question', 'terminal-first', allow({ updatedInput: fullAnswer(single) }), { manual: true });
scenario('question', 'timeout', null, { timeout: 2 });
scenario('mcp', 'accept', formAccept);
scenario('mcp', 'decline', { action: 'decline' });
scenario('mcp', 'cancel', { action: 'cancel' });
scenario('mcp', 'terminal-first', formAccept, { manual: true });
scenario('mcp', 'timeout', null, { timeout: 2 });
scenario('mcp', 'handoff', null, { manual: true, supplemental: true });

const selection = new Set(values.case ?? []);
for (const name of selection)
  if (!cases.some((item) => item.name === name))
    throw Error(`Unknown case ${name}; choose from ${cases.map(({ name }) => name).join(', ')}`);
const mkdir = (path) => mkdirSync(path, { recursive: true, mode: 0o700 });
const put = (path, data) => writeFileSync(path, data, { mode: 0o600 });
const json = (path, data) => put(path, JSON.stringify(data, null, 2) + '\n');
const append = (path, data) => appendFileSync(path, data, { mode: 0o600 });
const rows = (path) => existsSync(path)
  ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return { partialLine: line }; }
  })
  : [];
const sh = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'";
const shell = (...args) => args.map(sh).join(' ');
const mkroot = () => mkdtempSync('/tmp/ccdt-hook-exp-');

// From tui-delivery.mjs: never inherit auth, XDG, proxy, provider or CLI flags.
const envFor = (home, config, base) => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: home, CLAUDE_CONFIG_DIR: config,
  XDG_CONFIG_HOME: join(home, 'config'),
  XDG_DATA_HOME: join(home, 'data'),
  XDG_CACHE_HOME: join(home, 'cache'),
  LANG: 'C.UTF-8', TERM: 'xterm-256color', COLORTERM: 'truecolor',
  ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: base,
  CLAUDE_CODE_MAX_RETRIES: '0',
  HTTP_PROXY: base, HTTPS_PROXY: base, ALL_PROXY: base, NO_PROXY: '127.0.0.1',
  DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
});

function send(res, body, toolUse, text) {
  const message = {
    id: 'msg_' + randomUUID().replaceAll('-', ''), type: 'message', role: 'assistant', model: body.model,
    content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: 120, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  };
  const block = toolUse ?? { type: 'text', text };
  const stop_reason = toolUse ? 'tool_use' : 'end_turn';
  if (!body.stream) return res.end(JSON.stringify({ ...message, content: [block], stop_reason }));
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const event = (type, fields = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  event('message_start', { message });
  event('ping');
  event('content_block_start', { index: 0, content_block: toolUse ? { ...toolUse, input: {} } : { ...block, text: '' } });
  event('content_block_delta', { index: 0, delta: toolUse
    ? { type: 'input_json_delta', partial_json: JSON.stringify(toolUse.input) }
    : { type: 'text_delta', text } });
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 12 } });
  event('message_stop');
  res.end();
}

const dialogPattern = {
  bash: /Do you want to proceed\?|Allow this command\?/i,
  plan: /Exit plan mode\?|Would you like to proceed\?|Yes, and|manually approve edits|Approve (?:the |this )?plan/i,
  question: /Which test color\?.*\n(?:[^\n]*\n){0,8}[^\n]*\bBlue\b/i,
  mcp: /CCDT fixture form: enter a label and choose a flag\./,
};
const livePid = (pid) => {
  if (!pid) return 'not-started';
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').match(/\) (\S)/)?.[1] ?? 'unknown';
  } catch (error) {
    if (error.code === 'ENOENT') return 'gone';
    throw error;
  }
};

async function run(test) {
  const { name, kind, tool, input, event, payload, wait, timeout, manual } = test;
  const out = join(dir, name);
  mkdir(out);
  for (const file of ['api.jsonl', 'hooks.jsonl', 'mcp.jsonl', 'screens.txt', 'pty.bin']) put(join(out, file), '');
  const inLog = join(out, 'hooks.jsonl');
  const traceFile = join(out, 'signals.log');
  const root = mkroot();
  const home = join(root, 'home');
  const config = join(root, 'config');
  const cwd = join(root, 'project');
  const plans = join(cwd, 'plans');
  for (const path of [home, config, cwd, plans]) mkdir(path);
  const sessionId = randomUUID();
  const prompt = `ccdt-hook-case-${name}`;
  const modeProbe = `ccdt-hook-mode-probe-${name}`;
  const finishText = `CCDT turn finished: ${name}.`;
  const probeText = `CCDT mode probe finished: ${name}.`;
  const toolId = 'toolu_' + randomUUID().replaceAll('-', '');
  const outJson = payload === null ? null : hookOutput(event, payload);
  const hookCommand = (ms, value) => shell(process.execPath, hook, inLog, ms, JSON.stringify(value));
  const observe = { type: 'command', command: hookCommand(0, null), timeout: 5 };
  const state = {
    hasCompletedOnboarding: true, hasAcknowledgedCostThreshold: true, numStartups: 20,
    theme: 'dark', userID: randomUUID(),
    customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
    projects: { [cwd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
  };
  for (const path of [home, config]) json(join(path, '.claude.json'), state);
  const settings = {
    tui: 'default', effortLevel: 'low', plansDirectory: 'plans',
    permissions: { ask: [`Bash(${command})`], ...(kind === 'mcp' ? { allow: [tool] } : {}) },
    hooks: {
      ...(event === 'PreToolUse' ? {} : { PreToolUse: [{ matcher: tool, hooks: [observe] }] }),
      PostToolUse: [{ matcher: tool, hooks: [observe] }],
      PostToolUseFailure: [{ matcher: tool, hooks: [observe] }],
      [event]: [{
        matcher: kind === 'mcp' ? 'hookfixture' : tool,
        hooks: [{ type: 'command', command: hookCommand(timeout ? 'never' : wait, outJson), timeout: timeout ?? 20 }],
      }],
      UserPromptSubmit: [{ hooks: [observe] }],
      Stop: [{ hooks: [observe] }],
      ...(kind === 'mcp' ? { ElicitationResult: [{ matcher: 'hookfixture', hooks: [observe] }] } : {}),
    },
  };
  json(join(config, 'settings.json'), settings);
  const mcpConfig = join(root, 'mcp.json');
  json(mcpConfig, { mcpServers: kind === 'mcp' ? {
    hookfixture: { type: 'stdio', command: process.execPath, args: [mcp, join(out, 'mcp.jsonl')] },
  } : {} });
  const stats = { name, sessionId, tool, toolId, event, output: outJson, timeoutSeconds: timeout ?? 20, timeline: [] };
  const note = (event, data = {}) => stats.timeline.push({ at: Date.now(), event, ...data });
  let base, offered = false;
  const resultBlocks = [];
  const server = createServer((req, res) => void (async () => {
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) return res.writeHead(403).end();
    let raw = '';
    for await (const part of req) raw += part;
    const path = new URL(req.url, base).pathname;
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && path.endsWith('/count_tokens')) return res.end('{"input_tokens":120}');
    if (req.method !== 'POST' || path !== '/v1/messages')
      return res.writeHead(404).end('{"type":"error","error":{"type":"not_found_error","message":"Fixture route only"}}');
    const body = JSON.parse(raw);
    const available = body.tools?.map(({ name }) => name) ?? [];
    const users = (body.messages ?? []).filter(({ role }) => role === 'user');
    const contentOf = (message) => Array.isArray(message?.content) ? message.content : [{ type: 'text', text: message?.content }];
    const seenPrompt = users.some((message) => contentOf(message).some(({ text }) => text?.includes(prompt)));
    const seenProbe = users.some((message) => contentOf(message).some(({ text }) => text?.includes(modeProbe)));
    const results = users.flatMap(contentOf).filter((block) => block.type === 'tool_result' && block.tool_use_id === toolId);
    const toolUse = seenPrompt && !seenProbe && !offered && available.includes(tool)
      ? { type: 'tool_use', id: toolId, name: tool, input } : undefined;
    let planSetup;
    if (toolUse && kind === 'plan') {
      // ExitPlanMode uses a CLI-generated plan filename, not the plan sent in the tool call.
      // These builds don't send that path in the API context on startup in plan mode.
      // Seed only the basename the CLI tries to read inside this case's private plans dir.
      const attempts = readFileSync(traceFile, 'utf8').split(`"${plans}/`).slice(1);
      const file = attempts.map((s) => s.match(/^([\w-]+\.md)"/)?.[1]).find(Boolean);
      if (!file) throw Error('CLI did not name its plan file before the simulated tool call');
      put(join(plans, file), planText + '\n');
      planSetup = { path: join(plans, file), plan: planText };
    }
    if (toolUse) offered = true;
    if (results.length && !seenProbe) resultBlocks.push(...results);
    append(join(out, 'api.jsonl'), JSON.stringify({
      at: Date.now(), path, model: body.model, entry: req.headers['user-agent'], seenPrompt, seenProbe,
      available, toolSchema: toolUse ? body.tools.find(({ name }) => name === tool) : undefined,
      toolUse, toolResults: results,
      planSetup,
    }) + '\n');
    send(res, body, toolUse, seenProbe ? probeText : seenPrompt ? finishText : 'Local fixture startup.');
  })().catch((error) => {
    note('api-error', { error: String(error) });
    res.destroy(error);
  }));
  server.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));

  const size = { cols: 120, rows: 38 };
  const monitor = new headless.Terminal({ ...size, allowProposedApi: true });
  let pty, ended, activeDialog = false, firstDialog = false, firstResult = false;
  const targetInputs = () => rows(inLog).filter(({ input }) => input?.hook_event_name === event);
  const targetPid = () => targetInputs()[0]?.pid;
  const hookState = () => ({ hookPid: targetPid(), procState: livePid(targetPid()) });
  const snapshot = async (label) => {
    await new Promise((done) => monitor.write('', done));
    const buffer = monitor.buffer.active;
    const screen = Array.from({ length: size.rows }, (_, i) =>
      buffer.getLine(buffer.viewportY + i)?.translateToString(true) ?? '',
    ).join('\n').trimEnd();
    activeDialog = dialogPattern[kind].test(screen) &&
      (kind !== 'mcp' || /(?:Fixture label|Fixture flag|Submit|Cancel|Decline)/i.test(screen));
    if (label) {
      const meta = { label, buffer: buffer.type, activeDialog, ...hookState() };
      note('screen', meta);
      append(join(out, 'screens.txt'), `\n--- ${JSON.stringify({ at: Date.now(), ...meta })} ---\n${screen}\n`);
    }
    return screen;
  };
  async function until(check, ms) {
    const end = Date.now() + ms;
    do {
      const screen = await snapshot();
      if (activeDialog && !firstDialog) {
        firstDialog = true;
        await snapshot('first native dialog');
      }
      if (resultBlocks.length && !firstResult) {
        firstResult = true;
        note('first tool_result');
      }
      if (await check(screen)) return true;
      if (ended) return false;
      await delay(45);
    } while (Date.now() < end);
    return false;
  }
  const write = (input, label) => {
    note('pty-write', { input, label });
    pty.write(input);
  };
  async function terminalAnswer(screen) {
    if (kind === 'bash') write('1', 'approve Bash once');
    if (kind === 'plan') {
      const item = screen.match(/^[ │❯>]*(\d+)\. [^\n]*(?:manually approve edits|switch to default)/im)?.[1];
      if (!item) throw Error('No numbered manual-edit approval option visible in plan dialog');
      write(item, 'choose default (ask each time)');
    }
    if (kind === 'question') {
      if (!screen.includes('Blue')) throw Error('No Blue option visible');
      write('1', 'select first question choice (Blue)');
      if (!await until(() => resultBlocks.length, 450)) {
        const inspect = await snapshot('question after selection');
        if (/Submit/i.test(inspect)) write('\r', 'submit selected answer');
      }
    }
    if (kind === 'mcp') write('\x1b', 'cancel form via Esc');
  }

  try {
    await new Promise((done, fail) => {
      server.once('error', fail);
      server.listen(0, '127.0.0.1', done);
    });
    base = `http://127.0.0.1:${server.address().port}`;
    const args = [
      '--session-id', sessionId, '--permission-mode', kind === 'plan' ? 'plan' : 'default',
      '--setting-sources', 'user', '--strict-mcp-config', '--mcp-config', mcpConfig, '--model', 'sonnet',
      '--debug-file', join(out, 'cli-debug.log'),
    ];
    const trace = !!(manual || timeout || kind === 'plan');
    pty = spawn(trace ? '/usr/bin/strace' : cli, trace ? [
      '-f', '-ttt', '-e', 'trace=kill,tgkill,wait4,waitid' +
        (kind === 'plan' ? ',openat,newfstatat,statx,access' : ''),
      '-e', 'signal=HUP,INT,PIPE,TERM,KILL', '-o', traceFile, '--', cli, ...args,
    ] : args, {
      ...size, cwd, name: 'xterm-256color',
      env: { ...envFor(home, config, base), ENABLE_TOOL_SEARCH: 'false', GIT_ALLOW_PROTOCOL: 'file' },
    });
    const exit = new Promise((done) => pty.onExit((data) => { ended = data; note('pty-exit', data); done(); }));
    pty.onData((data) => {
      // Mirror bytes for evidence only; never send terminal replies generated by the mirror.
      monitor.write(data);
      append(join(out, 'pty.bin'), data);
    });
    stats.exit = () => exit;
    if (!await until((screen) => /❯/.test(screen) && monitor.modes.bracketedPasteMode, 10_000))
      throw Error('CLI did not reach the interactive prompt');
    await snapshot('startup');
    // MCP tools may not have been discovered yet at the instant the initial prompt is rendered.
    if (kind === 'mcp') await delay(400);
    write(`\x1b[200~${prompt}\x1b[201~`, 'fixture prompt');
    write('\r', 'submit prompt');
    if (!await until(() => offered, 8_000)) throw Error(`${tool} was not offered; see api.jsonl`);
    if (kind === 'mcp') {
      await until(() => targetInputs().length || resultBlocks.length, 2_500);
      await snapshot('while Elicitation hook pending');
    }

    if (manual || timeout) {
      // Snapshot before responding, and keep observing until the losing hook would have returned.
      await until(() => activeDialog || resultBlocks.length, 7_000);
      const onScreen = activeDialog;
      if (timeout) {
        await until(() => false, 3_200);
        const screen = await snapshot('after configured timeout, no keys sent');
        stats.beforeTerminal = { ...hookState(), activeDialog, toolResults: resultBlocks.length };
        if (activeDialog && !resultBlocks.length) await terminalAnswer(screen);
      } else if (onScreen) {
        // The first render can precede the component attaching its input handler.
        await delay(600);
        const screen = await snapshot('before terminal response');
        stats.beforeTerminal = { ...hookState(), activeDialog, toolResults: resultBlocks.length };
        if (activeDialog && !resultBlocks.length) await terminalAnswer(screen);
        await until(() => resultBlocks.length, 650);
        await snapshot('650ms after first terminal response at most');
        stats.afterTerminalEarly = { ...hookState(), activeDialog, toolResults: resultBlocks.length };
        await until(() => rows(inLog).filter(({ input }) => input?.hook_event_name === 'Stop').length > 0, 5_600);
        await snapshot('after terminal response, before original hook deadline if early');
        stats.afterTerminal = { ...hookState(), activeDialog, toolResults: resultBlocks.length };
        const started = targetInputs()[0]?.at;
        if (started) await until(() => false, Math.max(0, started + wait + 700 - Date.now()));
      }
    } else {
      await until(() => resultBlocks.length, 7_500);
    }
    const stopped = await until((screen) =>
      screen.includes(finishText) && rows(inLog).some(({ input }) => input?.hook_event_name === 'Stop'),
    resultBlocks.length || manual || timeout ? 4_000 : 300);
    if (stopped) await until((screen) => !screen.includes('running Stop hook') && /^❯\s*$/m.test(screen), 2_000);
    await snapshot('after decision, before teardown');
    stats.observed = {
      dialogSeen: firstDialog, dialogStillVisible: activeDialog, targetHookInputs: targetInputs().length,
      ...hookState(), toolResults: resultBlocks.length, turnFinished: stopped,
      fixtureFileExists: existsSync(join(cwd, basename(command.split(' ').at(-1)))),
    };
    if (kind === 'plan' && stopped) {
      write(`\x1b[200~${modeProbe}\x1b[201~`, 'probe final permission_mode');
      write('\r', 'submit mode probe');
      await until((screen) => screen.includes(probeText), 5_000);
      await snapshot('after permission mode probe');
    }
  } catch (error) {
    stats.error = String(error);
    if (pty) await snapshot('failure');
  } finally {
    // Cleanup is separately timestamped; do not confuse it with the loser of a decision.
    note('teardown');
    if (pty && !ended) {
      pty.kill('SIGHUP');
      await Promise.race([stats.exit(), delay(1_000)]);
    }
    delete stats.exit;
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    monitor.dispose();
    rmSync(root, { recursive: true, force: true });
    json(join(out, 'result.json'), stats);
    console.log(`${name}: ${JSON.stringify(stats.observed ?? stats.error)}`);
  }
  return { ...stats, toolResults: resultBlocks };
}

mkdir(dir);
const versionHome = mkroot();
let version;
try {
  version = execFileSync(cli, ['--version'], {
    cwd: versionHome, env: envFor(versionHome, versionHome, 'http://127.0.0.1:9'), encoding: 'utf8',
  }).trim();
} finally {
  rmSync(versionHome, { recursive: true, force: true });
}
const selected = cases.filter(({ name, fallbackOnly, supplemental }) =>
  selection.size ? selection.has(name) : !fallbackOnly && !supplemental);
const results = [];
for (let i = 0; i < selected.length; i += jobs)
  results.push(...await Promise.all(selected.slice(i, i + jobs).map(run)));
if (!selection.size && !results.find(({ name }) => name === 'question-multi')?.toolResults.some(
  ({ content }) => JSON.stringify(content).includes(answers[shapes.question]),
)) results.push(await run(cases.find(({ fallbackOnly }) => fallbackOnly)));
json(join(dir, 'summary.json'), { version, cli, results: results.map(({ timeline, ...result }) => result) });
if (results.some(({ error }) => error)) process.exitCode = 1;
