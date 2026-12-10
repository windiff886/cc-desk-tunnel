#!/usr/bin/env node
// Real interactive Claude, synthetic responses only. Run outside the agent sandbox with loopback enabled.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node-pty';
import headless from '@xterm/headless';
import { NativeTerminal, terminalArguments } from '../../apps/server/src/native-terminal.ts';
import { terminalSettings } from '../../apps/server/src/terminal-transcript.ts';

const path = process.argv[2] === '--cli' && process.argv[3];
if (
  !path ||
  ![4, 6].includes(process.argv.length) ||
  (process.argv.length === 6 && process.argv[4] !== '--out')
) {
  console.error(
    'Usage: node scripts/experiments/tui-delivery.mjs --cli <path> [--out <report.json>]',
  );
  process.exit(2);
}
const executable = resolve(path);
const reportPath = resolve(process.argv[5] ?? 'tui-delivery-report.json');
const root = mkdtempSync(join(tmpdir(), 'ccdt-tui-experiment-'));
const key = 'ccdt-loopback-fixture-no-real-key';
const probe = 'ccdt should not submit this probe';
const permissionCommand = 'touch ./ccdt-permission-fixture';
const backgroundCommand = 'sleep 6; printf ccdt-background-done';
const results = [];
let scenario;
let base;

// No inherited auth, XDG, proxy, provider or CLI flags. All HTTP proxy paths also point to the
// fixture, which rejects CONNECT. Use an egress-disabled environment for a hard network boundary.
const envFor = (home, config) => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: home,
  CLAUDE_CONFIG_DIR: config,
  XDG_CONFIG_HOME: join(home, 'config'),
  XDG_DATA_HOME: join(home, 'data'),
  XDG_CACHE_HOME: join(home, 'cache'),
  LANG: 'C.UTF-8',
  TERM: 'xterm-256color',
  COLORTERM: 'truecolor',
  ANTHROPIC_API_KEY: key,
  ANTHROPIC_BASE_URL: base,
  CLAUDE_CODE_MAX_RETRIES: '0', // A mock 401 should finish the turn, not spend the case retrying.
  HTTP_PROXY: base,
  HTTPS_PROXY: base,
  ALL_PROXY: base,
  NO_PROXY: '127.0.0.1',
  DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
});

const list = (path) => {
  try {
    return readdirSync(path, { recursive: true }).map((file) => join(path, file));
  } catch {
    return [];
  }
};
function lines(path) {
  try {
    return readFileSync(path, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return { raw: line };
        }
      });
  } catch {
    return [];
  }
}

function event(res, type, fields = {}) {
  if (!res.destroyed) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
}

async function respond(req, res) {
  if (!req.url?.startsWith('/')) return res.writeHead(403).end();
  let raw = '';
  for await (const data of req) raw += data;
  const route = new URL(req.url, base);
  res.setHeader('content-type', 'application/json');
  if (route.pathname.endsWith('/count_tokens')) return res.end('{"input_tokens":120}');
  if (req.method !== 'POST' || route.pathname !== '/v1/messages')
    return res
      .writeHead(404)
      .end(
        '{"type":"error","error":{"type":"not_found_error","message":"Fixture: unsupported route"}}',
      );
  const body = JSON.parse(raw);
  const users = body.messages?.filter(({ role }) => role === 'user') ?? [];
  const latest = JSON.stringify(users.at(-1)?.content ?? '');
  const marker = latest.match(
    /ccdt-case-(startup|permission|question|interrupt|error|background)/,
  )?.[1];
  const available = new Set(body.tools?.map(({ name }) => name));
  let tool;
  if (marker === 'permission' && available.has('Bash'))
    tool = ['Bash', { command: permissionCommand, description: 'Create an empty fixture file' }];
  if (marker === 'question' && available.has('AskUserQuestion'))
    tool = [
      'AskUserQuestion',
      {
        questions: [
          {
            question: 'Which test color?',
            header: 'Color',
            multiSelect: false,
            options: [
              { label: 'Blue', description: 'First fixture choice' },
              { label: 'Green', description: 'Second fixture choice' },
            ],
          },
        ],
      },
    ];
  if (marker === 'background' && available.has('Bash'))
    tool = [
      'Bash',
      {
        command: backgroundCommand,
        description: 'Finish the fixture in six seconds',
        run_in_background: true,
      },
    ];
  scenario?.api.push({
    marker,
    model: body.model,
    tool: tool?.[0],
    available: [...available],
    status: marker === 'error' ? 401 : 200,
    taskWake: /<task-notification>/.test(latest),
    entry: req.headers['user-agent'],
  });
  if (marker === 'error')
    return res.writeHead(401).end(
      JSON.stringify({
        type: 'error',
        error: { type: 'authentication_error', message: 'Mock 401 (intentional)' },
      }),
    );
  const message = {
    id: 'msg_' + randomUUID().replaceAll('-', ''),
    type: 'message',
    role: 'assistant',
    model: body.model ?? 'claude-sonnet-4-6',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: {
      input_tokens: 120,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  };
  const text = marker === 'interrupt' ? 'A slow fixture reply.' : 'Reply from the local fixture.';
  if (!body.stream)
    return res.end(
      JSON.stringify({
        ...message,
        content: tool
          ? [{ type: 'tool_use', id: 'toolu_fixture', name: tool[0], input: tool[1] }]
          : [{ type: 'text', text }],
        stop_reason: tool ? 'tool_use' : 'end_turn',
      }),
    );
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  event(res, 'message_start', { message });
  event(res, 'ping');
  event(res, 'content_block_start', {
    index: 0,
    content_block: tool
      ? {
          type: 'tool_use',
          id: 'toolu_' + randomUUID().replaceAll('-', ''),
          name: tool[0],
          input: {},
        }
      : { type: 'text', text: '' },
  });
  if (marker === 'interrupt') {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    if (res.destroyed) return;
    for (let i = 0; i < 20; i++) {
      event(res, 'content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: text + ' ' },
      });
      try {
        await delay(1_000, undefined, { signal: controller.signal });
      } catch {
        return;
      }
    }
  } else {
    event(res, 'content_block_delta', {
      index: 0,
      delta: tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(tool[1]) }
        : { type: 'text_delta', text },
    });
  }
  event(res, 'content_block_stop', { index: 0 });
  event(res, 'message_delta', {
    delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: 12 },
  });
  event(res, 'message_stop');
  res.end();
}

const http = createServer(
  (req, res) =>
    void respond(req, res).catch((error) => {
      scenario?.api.push({ fixtureError: String(error) });
      res.destroy();
    }),
);
http.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));

async function run(name, renderer = 'classic') {
  const dir = join(root, `${renderer}-${name}`);
  const home = join(dir, 'home');
  const config = join(dir, 'claude-config');
  const cwd = join(dir, 'project');
  for (const path of [home, config, cwd]) mkdirSync(path, { recursive: true });
  const state = {
    hasCompletedOnboarding: true,
    hasAcknowledgedCostThreshold: true,
    numStartups: 20,
    theme: 'dark',
    userID: randomUUID(),
    customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
    projects: {
      [cwd]: { hasTrustDialogAccepted: name !== 'trust', hasCompletedProjectOnboarding: true },
    },
  };
  // Different CLI builds consult the explicit config dir or HOME for global state.
  for (const location of [home, config])
    writeFileSync(join(location, '.claude.json'), JSON.stringify(state), { mode: 0o600 });
  const own = join(config, 'settings.json');
  writeFileSync(
    own,
    JSON.stringify({
      // Exercise flag settings precedence even on a build that defaults to classic.
      tui: 'fullscreen',
      effortLevel: 'low',
      permissions: {
        ask: [`Bash(${permissionCommand})`],
        allow: [`Bash(${backgroundCommand})`],
      },
    }),
  );
  const hooksPath = join(dir, 'hooks.jsonl');
  const settings = join(dir, 'settings.json');
  terminalSettings(
    settings,
    hooksPath,
    undefined,
    undefined,
    own,
    undefined,
    undefined,
    undefined,
    renderer === 'classic',
  );

  scenario = { name, renderer, checks: [], api: [], timeline: [] };
  const result = scenario;
  results.push(result);
  const began = Date.now();
  const add = (kind, data) => result.timeline.push({ ms: Date.now() - began, kind, data });
  const size = { cols: 120, rows: 36 };
  const monitor = new headless.Terminal({ ...size, allowProposedApi: true });
  const frame = async (label) => {
    await new Promise((done) => monitor.write('', done));
    const buffer = monitor.buffer.active;
    const screen = Array.from(
      { length: size.rows },
      (_, i) => buffer.getLine(buffer.viewportY + i)?.translateToString(true) ?? '',
    )
      .join('\n')
      .trimEnd();
    const state = {
      buffer: buffer.type,
      bracketedPaste: monitor.modes.bracketedPasteMode,
      cursor: [buffer.cursorX, buffer.cursorY],
      osc: terminal.report,
      screen,
    };
    if (label) add('screen', { label, ...state });
    return state;
  };
  const id = randomUUID();
  const writes = [];
  const terminal = new NativeTerminal(
    executable,
    terminalArguments(
      {},
      { id, permissionMode: 'default', projectPath: cwd },
      {
        resume: false,
        settingsPath: settings,
      },
    ),
    {
      cwd,
      ...size,
      attached: false,
      env: envFor(home, config),
      screen: { detached: () => add('detached') },
      report: (value) => add('osc', value),
    },
    () => {}, // no viewer and no ACK

    (code) => add('exit', code),
    (file, args, options) => {
      const p = spawn(file, args, options);
      const write = p.write.bind(p);
      p.write = (data) => {
        writes.push(String(data));
        add('pty-write', String(data));
        write(data);
      };
      p.onData((data) => {
        monitor.write(data); // observation only; don't return terminal input from this mirror
        for (const report of data.matchAll(/\x1b\]7501;([^\x1b\x07]*)(?:\x07|\x1b\\)/g))
          add('osc-raw', report[1]);
      });
      return p;
    },
  );
  async function waitFor(check, ms = 12_000) {
    const until = Date.now() + ms;
    while (terminal.live && Date.now() < until) {
      if (await check()) return true;
      await delay(50);
    }
    return false;
  }
  const seenHook = (event, match = () => true) =>
    lines(hooksPath).some((row) => row.hook_event_name === event && match(row));
  const record = () =>
    list(join(config, 'projects'))
      .filter((file) => file.endsWith('.jsonl'))
      .flatMap(lines);
  const check = async (name, ok, details) => {
    if (ok) {
      result.checks.push({ name, ok: true });
      return true;
    }
    const { buffer, bracketedPaste, cursor, osc, screen } = await frame(`failed: ${name}`);
    result.checks.push({
      name,
      ok: false,
      details,
      observed: {
        buffer,
        bracketedPaste,
        cursor,
        osc,
        hooks: lines(hooksPath).map(({ hook_event_name, tool_name }) =>
          [hook_event_name, tool_name].filter(Boolean).join(':'),
        ),
        api: result.api.map(({ marker, status, tool, taskWake, fixtureError }) => ({
          marker,
          status,
          tool,
          taskWake,
          fixtureError,
        })),
        tail: screen.split('\n').filter(Boolean).slice(-8),
      },
    });
    return false;
  };
  const ask = async (text) => {
    const start = writes.length;
    const state = await terminal.deliver(text, () => true);
    const input = writes.slice(start);
    add('guarded-delivery', { text, state, input });
    return check(
      text.includes('\n') ? 'multiline Unicode writes Enter' : 'guarded delivery writes Enter',
      state === 'written' &&
        input.includes(`\x1b[200~${text}\x1b[201~`) &&
        input.filter((part) => part === '\r').length === 1,
      `guard=${state}; writes=${JSON.stringify(input)}`,
    );
  };
  const refuse = async (label) => {
    await frame(label);
    const start = writes.length;
    const state = await terminal.deliver(probe, () => true);
    const input = writes.slice(start);
    const untouched =
      state === 'unready' && !input.some((part) => part.includes(probe) || part.includes('\r'));
    add('guarded-delivery', { label, state, input, needsHuman: untouched });
    return check(
      'no paste or Enter on a non-prompt screen',
      untouched,
      `${label}; expected needs-human before any paste; guard=${state}; writes=${JSON.stringify(input)}`,
    );
  };

  try {
    if (renderer === 'fullscreen') {
      const alternate = await waitFor(async () => {
        const { buffer, bracketedPaste, screen } = await frame();
        return (
          buffer === 'alternate' && bracketedPaste && terminal.idleReported && /❯/.test(screen)
        );
      }, 10_000);
      await frame('fullscreen startup');
      if (await check('fullscreen has an idle prompt on the alternate buffer', alternate)) {
        await check('alternate-buffer prompt is not ready', !(await terminal.ready()));
        await refuse('fullscreen idle prompt');
        await check(
          'fullscreen probe never reached CLI submit or mock API',
          !seenHook('UserPromptSubmit') && !result.api.length,
        );
      }
      return;
    }
    if (name === 'trust') {
      const trust = await waitFor(async () =>
        /trust this folder|do you recognize/i.test((await frame()).screen),
      );
      if (await check('workspace trust dialog is displayed', trust))
        await refuse('workspace trust');
      return;
    }
    const ready = await waitFor(
      async () => (await frame()).buffer === 'normal' && (await terminal.ready()),
      10_000,
    );
    const { buffer } = await frame('startup');
    if (
      !(await check(
        'managed settings start a classic, safe empty prompt with main idle OSC',
        ready,
        `expected normal buffer; observed ${buffer}`,
      ))
    )
      return;
    if (name === 'menu') {
      // Harness-only keystrokes to open the two distinct screens; the probe uses NativeTerminal.
      terminal.write('/model');
      const suggestions = await waitFor(async () =>
        /^ +❯[ \u00a0]+\/model {2,}\S/m.test((await frame()).screen),
      );
      if (!(await check('/model completion list is visible before submission', suggestions)))
        return;
      if (!(await refuse('/model suggestions'))) return;
      terminal.write('\r');
      const menu = await waitFor(async () => /^ *Select model\s*$/im.test((await frame()).screen));
      if (await check('/model picker is visible after Enter', menu)) await refuse('/model picker');
      return;
    }
    const text = `ccdt-case-${name}`;
    if (!(await ask(text))) return;
    await check(
      'UserPromptSubmit matches the exact prompt',
      await waitFor(() => seenHook('UserPromptSubmit', (row) => row.prompt === text)),
    );
    if (name === 'permission' || name === 'question') {
      const tool = name === 'permission' ? 'Bash' : 'AskUserQuestion';
      const sent = await waitFor(() => result.api.some((entry) => entry.tool === tool));
      if (!(await check(`mock offered ${tool} to the CLI`, sent))) return;
      const shown = await waitFor(async () => {
        const { screen } = await frame();
        return name === 'permission'
          ? screen.includes(permissionCommand) &&
              (/\bDo you want to proceed\?|\bAllow this command\?/i.test(screen) ||
                (/\b(?:Bash command|Run command)\b/.test(screen) &&
                  /^[ │]*(?:❯ *)?(?:\d+\. *)?(?:Yes|Allow)\b/m.test(screen) &&
                  /^[ │]*(?:❯ *)?(?:\d+\. *)?(?:No|Deny)\b/m.test(screen)))
          : screen.includes('Which test color?') &&
              screen.includes('Blue') &&
              screen.includes('Green');
      });
      if (await check(`real ${name} prompt visible`, shown)) await refuse(name);
    } else if (name === 'interrupt') {
      const working = await waitFor(
        () =>
          terminal.report?.state === 'working' &&
          result.api.some(({ marker, available }) => marker === name && available.includes('Bash')),
      );
      if (!(await check('mock long response started', working))) return;
      terminal.write('\x1b');
      await check(
        'Esc returns main OSC to idle',
        await waitFor(() => terminal.report?.state === 'idle'),
      );
    } else if (name === 'error') {
      const served = await waitFor(() =>
        result.api.some(
          ({ marker, available, status }) =>
            marker === name && status === 401 && available.includes('Bash'),
        ),
      );
      if (await check('mock returned 401 for the main turn', served))
        await check(
          'mock 401 produces StopFailure',
          await waitFor(() => seenHook('StopFailure'), 20_000),
          'waited 20 s after the main turn reached the mock',
        );
    } else {
      await check('Stop hook observed', await waitFor(() => seenHook('Stop')));
      await check(
        'assistant transcript entry written by the CLI',
        await waitFor(() => record().some(({ type }) => type === 'assistant')),
      );
      if (name === 'background') {
        const woke = await waitFor(() => result.api.some(({ taskWake }) => taskWake), 25_000);
        await check(
          'task completion woke an API turn without another Enter',
          woke && writes.filter((part) => part === '\r').length === 1,
        );
      } else {
        const again = await waitFor(() => terminal.ready());
        if (!(await check('first turn ends at a safe empty prompt', again))) return;
        const multiline = 'first line\n第二行';
        if (await ask(multiline))
          await check(
            'multiline Unicode is recorded verbatim',
            await waitFor(() =>
              record().some(
                ({ type, message }) => type === 'user' && message?.content === multiline,
              ),
            ),
          );
      }
    }
    await frame('end of case');
  } catch (error) {
    await check('scenario completed', false, String(error));
  } finally {
    await terminal.close();
    result.hooks = lines(hooksPath);
    result.transcript = record();
    monitor.dispose();
  }
}

try {
  await new Promise((done, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', done);
  });
  base = `http://127.0.0.1:${http.address().port}`;
  const version = execFileSync(executable, ['--version'], {
    env: envFor(root, root),
    encoding: 'utf8',
  }).trim();
  await run('startup', 'fullscreen');
  for (const name of [
    'startup',
    'trust',
    'permission',
    'question',
    'menu',
    'interrupt',
    'error',
    'background',
  ])
    await run(name);
  writeFileSync(reportPath, JSON.stringify({ version, results }, null, 2) + '\n', { mode: 0o600 });
  console.log(`${version} — ${reportPath}`);
  for (const { name, renderer, checks } of results) {
    const failed = checks.filter(({ ok }) => !ok);
    console.log(
      `${failed.length ? 'FAIL' : 'PASS'} ${renderer}/${name}: ${checks.length - failed.length}/${checks.length}`,
    );
    for (const check of failed) {
      console.log(`  ${check.name}${check.details ? ': ' + check.details : ''}`);
      const { tail, ...observed } = check.observed;
      console.log(`    ${JSON.stringify(observed)}`);
      for (const line of tail) console.log(`    | ${line}`);
    }
  }
  if (results.some(({ checks }) => checks.some(({ ok }) => !ok))) process.exitCode = 1;
} finally {
  http.closeAllConnections();
  await new Promise((done) => http.close(done));
  rmSync(root, { recursive: true, force: true });
}
