import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Readable } from 'node:stream';
import type { Query, query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { runClaude, type ClaudeRun } from '../src/claude.ts';
import { NativeInput } from '../src/native-input.ts';
import { MessageQueues } from '../src/message-queue.ts';
import { DomainError } from '../src/errors.ts';
import { SessionStore } from '../src/store.ts';
import { checkTurnRuntime, readRuntime, writeRuntime } from '../src/runtime.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function directory(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'ccdt-runtime-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('the global runtime defaults to SDK, survives rereads and fails closed on invalid saved state', (t) => {
  const path = directory(t);
  assert.equal(readRuntime(path), 'sdk');
  assert.equal(readRuntime(path, 'tui'), 'tui');
  writeRuntime(path, 'sdk');
  assert.equal(readRuntime(path, 'tui'), 'sdk');
  writeRuntime(path, 'tui');
  assert.equal(readRuntime(path), 'tui');
  writeRuntime(path, 'sdk');
  assert.equal(readRuntime(path), 'sdk');
  writeFileSync(join(path, 'runtime.json'), '{');
  assert.throws(() => readRuntime(path), SyntaxError);
});

test('TUI refuses browser and ACP, refuses a new message while SDK drains, and otherwise permits on-demand startup', () => {
  const available = { browser: false, acp: false, sdkRun: false };
  const cases = [
    [{ browser: true }, 'runtime_browser'],
    [{ acp: true }, 'runtime_acp'],
    [{ sdkRun: true }, 'runtime_switching'],
  ] as const;
  for (const [change, code] of cases) {
    const send = { ...available, ...change };
    assert.throws(() => checkTurnRuntime('tui', send), { code });
    assert.doesNotThrow(() => checkTurnRuntime('sdk', send));
  }
  assert.doesNotThrow(() => checkTurnRuntime('tui', available));
});

// The SDK producer owns its queue and can try admitting a new turn before the host reads a result.
function fakeQuery() {
  const output = new Readable({ objectMode: true, read() {} });
  let request!: Parameters<typeof query>[0];
  let closed = false;
  const model: string[] = [];
  const start = (values: typeof request) => {
    request = values;
    return Object.assign(output, {
      initializationResult: async () => ({ commands: [], models: [], account: {} }),
      getContextUsage: async () => {
        throw new Error('no context in fixture');
      },
      close: () => {
        if (!closed) output.push(null);
        closed = true;
      },
    }) as unknown as Query;
  };
  async function admit(text: string) {
    const gate = request.options!.hooks!.UserPromptSubmit![0]!;
    assert.equal(gate.onFailure, 'block');
    const hook = await gate.hooks[0]!(
      { hook_event_name: 'UserPromptSubmit', prompt: text } as never,
      undefined,
      { signal: new AbortController().signal },
    );
    if (!('decision' in hook) || hook.decision !== 'block') model.push(text);
  }
  async function approve() {
    return request.options!.canUseTool!(
      'Bash',
      { command: 'echo test' },
      {
        signal: new AbortController().signal,
        toolUseID: 'test-tool',
        requestId: 'test-request',
        suggestions: [],
      },
    );
  }
  function result(uuid: string, queued = 0) {
    output.push({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'test-task', task_type: 'local_bash', description: 'test' }],
    } as SDKMessage);
    output.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      user_message_uuid: uuid,
      queued_turn_count: queued,
      result: 'first result',
      usage: { output_tokens: 4 },
      modelUsage: {},
    } as SDKMessage);
  }
  return {
    start,
    approve,
    admit,
    result,
    model,
    stream: () => (request.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator](),
    end: () => output.push(null),
    closed: () => closed,
  };
}
function sdkFixture(t: TestContext, overrides: Partial<ClaudeRun> = {}) {
  const path = directory(t);
  const sessionId = randomUUID();
  const input = new NativeInput(sessionId, () => {});
  const controller = new AbortController();
  t.after(() => controller.abort());
  const controls: ClaudeRun['controls'] = {};
  const fake = fakeQuery();
  const running = runClaude(
    { executable: 'unused-fake' },
    {
      sessionId,
      nativeRoot: sessionId,
      projectPath: path,
      permissionMode: 'default',
      input,
      controls,
      dataDir: path,
      resume: false,
      signal: controller.signal,
      emit: (event) => {
        if (event.type === 'run.error') assert.fail(event.message);
      },
      approve: () => assert.fail('no approval expected'),
      waiting: () => assert.fail('not waiting for background work'),
      turnEnded: () => {},
      ...overrides,
    },
    fake.start,
  );
  return { fake, input, running, controls };
}

test(
  'a switch during SDK approval lets the turn finish but blocks already-written input and autonomous wake-ups',
  { skip: process.platform === 'win32' },
  async (t) => {
    const waiting = deferred<void>();
    const answer = deferred<{ allowed: boolean }>();
    const turns: Parameters<ClaudeRun['turnEnded']>[0][] = [];
    const { fake, input, running, controls } = sdkFixture(t, {
      approve: () => {
        waiting.resolve();
        return answer.promise;
      },
      turnEnded: (turn) => turns.push(turn),
    });
    const stream = fake.stream();
    const id = randomUUID();
    input.submit(id, 'first prompt');
    assert.equal((await stream.next()).value?.uuid, id);
    await fake.admit('first prompt');
    const decision = fake.approve();
    await waiting.promise;
    input.submit(randomUUID(), 'queued prompt');
    await stream.next(); // The SDK already holds this one when the switch is made.
    input.retire();
    controls.retire?.();
    const pending = stream.next();
    assert.equal(fake.closed(), false, 'SDK control channel remains open for approval');
    answer.resolve({ allowed: true });
    assert.equal((await decision)?.behavior, 'allow');
    fake.result(id, 1);
    await fake.admit('queued prompt');
    await fake.admit('background completion');
    fake.end();
    assert.deepEqual(fake.model, ['first prompt']);
    assert.equal(await running, 'completed');
    assert.equal((await pending).done, true);
    assert.equal(turns.length, 1);
    assert.equal(turns[0]!.background, false);
  },
);

test(
  'a switch closes the SDK immediately when the run is only waiting for background work',
  { skip: process.platform === 'win32' },
  async (t) => {
    const waiting = deferred<void>();
    const { fake, input, running, controls } = sdkFixture(t, {
      waiting: (background) => {
        if (background) waiting.resolve();
      },
    });
    const id = randomUUID();
    input.submit(id, 'leave a background task');
    await fake.stream().next();
    await fake.admit('leave a background task');
    fake.result(id);
    await Promise.race([waiting.promise, running.then((status) => assert.fail(status))]);
    input.retire();
    controls.retire?.();
    assert.equal(fake.closed(), true);
    assert.equal(await running, 'completed');
    assert.deepEqual(fake.model, ['leave a background task']);
  },
);

test('the terminal receipt ledger never replays an unfinished request after a service restart', (t) => {
  const path = mkdtempSync(join(tmpdir(), 'ccdt-terminal-ledger-'));
  let store = new SessionStore(path);
  t.after(() => {
    store.close();
    rmSync(path, { recursive: true, force: true });
  });
  const session = store.create(randomUUID(), 'new', '/project', {
    id: randomUUID(),
    name: 'fixture',
    platform: 'linux',
  });
  const terminalId = randomUUID();
  const written = randomUUID();
  const ended = randomUUID();
  store.saveTerminalDelivery(session.id, 'first command', {
    terminalId,
    requestId: written,
    stage: 'written',
  });
  store.saveTerminalDelivery(session.id, 'second command', {
    terminalId,
    requestId: ended,
    stage: 'ended',
    outcome: 'completed',
  });
  store.close();
  store = new SessionStore(path);
  assert.deepEqual(store.terminalDelivery(session.id, written), {
    command: 'first command',
    receipt: { terminalId, requestId: written, stage: 'unknown', reason: 'outcome_unknown' },
  });
  assert.equal(store.terminalDelivery(session.id, ended)?.receipt.outcome, 'completed');
  store.delete(session.id);
  assert.equal(store.terminalDelivery(session.id, written), undefined);
});

test('restart keeps only paused, not-yet-handed-off queue items and retains the unknown receipt', (t) => {
  const path = mkdtempSync(join(tmpdir(), 'ccdt-queue-ledger-'));
  let store = new SessionStore(path);
  t.after(() => {
    store.close();
    rmSync(path, { recursive: true, force: true });
  });
  const session = store.create(randomUUID(), 'queued', '/project', {
    id: randomUUID(),
    name: 'fixture',
    platform: 'linux',
  });
  const written = { id: randomUUID(), text: 'may have arrived' };
  const next = { id: randomUUID(), text: 'not yet dispatched' };
  store.saveQueue(session.id, { paused: false, items: [written, next] });
  store.saveTerminalDelivery(
    session.id,
    JSON.stringify({ source: 'queue', requestId: written.id }),
    { terminalId: randomUUID(), requestId: written.id, stage: 'written' },
  );
  store.close();
  store = new SessionStore(path);
  assert.deepEqual(store.queue(session.id), { paused: true, items: [next] });
  assert.equal(store.terminalDelivery(session.id, written.id)?.receipt.stage, 'unknown');
  assert.equal(store.terminalDelivery(session.id, next.id), undefined);
});

test('the TUI queue keeps an in-flight item until handoff and pauses only the remaining items on unknown', async (t) => {
  const path = mkdtempSync(join(tmpdir(), 'ccdt-queue-handoff-'));
  const store = new SessionStore(path);
  t.after(() => {
    store.close();
    rmSync(path, { recursive: true, force: true });
  });
  const { id: sessionId } = store.create(randomUUID(), 'queued', '/project', {
    id: randomUUID(),
    name: 'fixture',
    platform: 'linux',
  });
  const queues = new MessageQueues(store, () => {});
  const itemId = randomUUID(),
    nextId = randomUUID(),
    requestId = randomUUID();
  const add = {
    type: 'queue.add',
    sessionId,
    requestId,
    itemId,
    text: 'first',
    scenario: 'chat',
  } as const;
  const handoff = deferred<void>();
  const dispatch = queues.command(add, 'idle', () => handoff.promise, true);
  assert.equal(store.queue(sessionId).items[0]?.id, itemId);
  assert.equal(queues.dispatching(sessionId), true);
  const none = () => assert.fail('must not dispatch a second item');
  await assert.rejects(
    queues.command({ type: 'queue.remove', sessionId, requestId, itemId }, 'busy', none, true),
    { code: 'queue_dispatching' },
  );
  await queues.command({ ...add, itemId: nextId, text: 'later' }, 'busy', none, true);
  await assert.rejects(
    queues.command(
      { type: 'queue.send', sessionId, requestId, itemId: nextId },
      'busy',
      none,
      true,
    ),
    { code: 'queue_tui_busy' },
  );
  // The receipt is written before releasing queue custody.
  store.saveTerminalDelivery(sessionId, JSON.stringify({ source: 'queue' }), {
    terminalId: randomUUID(),
    requestId: itemId,
    stage: 'unknown',
  });
  queues.pause(sessionId);
  handoff.resolve();
  await dispatch;
  assert.deepEqual(
    store.queue(sessionId).items.map((item) => item.id),
    [nextId],
  );
  assert.equal(store.queue(sessionId).paused, true);
  await queues.command(add, 'idle', none, true);
  assert.deepEqual(
    store.queue(sessionId).items.map((item) => item.id),
    [nextId],
  );
  await assert.rejects(
    queues.command(
      { type: 'queue.resume', sessionId, requestId },
      'idle',
      () => {
        throw new DomainError('terminal_failed', 'launch failed before a receipt existed');
      },
      true,
    ),
    { code: 'terminal_failed' },
  );
  assert.equal(store.queue(sessionId).paused, true);
  assert.equal(store.queue(sessionId).items[0]?.id, nextId);
});
