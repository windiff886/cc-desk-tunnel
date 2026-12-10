import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sendScheduledPrompt } from '../src/schedules.ts';

test('scheduled sends ask the server to route once, and only an explicit defer can be retried', async () => {
  const commands = [];
  const answer = (code) => async (command) => {
    commands.push(command);
    if (code) throw Object.assign(new Error(code), { code });
  };
  assert.equal(await sendScheduledPrompt(answer(), 'session-1', '定时任务'), true);
  assert.deepEqual(commands, [
    {
      type: 'message.send',
      source: 'schedule',
      scenario: 'chat',
      sessionId: 'session-1',
      text: '定时任务',
    },
  ]);
  assert.equal(await sendScheduledPrompt(answer('schedule_deferred'), 'session-1', 'x'), false);
  for (const code of [
    'execution_offline',
    'runtime_switching',
    'terminal_waiting',
    'terminal_unready',
  ])
    await assert.rejects(sendScheduledPrompt(answer(code), 'session-1', 'x'), { code });
  assert.equal(commands.length, 6);
  assert.ok(commands.every((command) => command.type === 'message.send'));
});

test('a scheduled TUI draft needs attention and is not retried as a busy turn', async () => {
  const response = async () => ({ terminal: { delivery: { stage: 'pending' } } });
  assert.equal(await sendScheduledPrompt(response, 'session-1', 'x'), 'awaiting_terminal');
});
