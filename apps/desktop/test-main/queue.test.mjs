import assert from 'node:assert/strict';
import { test } from 'node:test';
import { queueHold, tuiTurnBusy } from '../src/queue.ts';

test('a queue says why it sends nothing yet only where that is not plain to see', () => {
  const items = [{ id: '1', text: 'next', scenario: 'chat' }];
  const session = (activeRun) => ({ id: 's', activeRun });
  const running = { id: 'r', status: 'running', connectionId: 'c' };
  assert.equal(queueHold({ paused: false, items }, session(running)), undefined);
  assert.equal(queueHold({ paused: false, items }, session(null)), undefined);
  assert.equal(queueHold({ paused: true, items }, session(running)), 'paused');
  assert.equal(
    queueHold({ paused: false, items }, session({ ...running, waiting: 'background' })),
    'background',
  );
  assert.equal(
    queueHold({ paused: false, items }, session({ ...running, surface: 'terminal' })),
    'terminal',
  );
});

test('TUI can queue while the terminal works; only a human-opened terminal holds the queue', () => {
  const working = { surface: 'terminal', activity: 'working', managedTerminal: true };
  const idle = { ...working, activity: 'idle' };
  const manual = { ...idle, managedTerminal: undefined };
  const queue = { paused: false, items: [{ id: 'next', text: 'next' }] };
  assert.equal(queueHold(queue, { activeRun: working }, 'tui'), undefined);
  assert.equal(queueHold(queue, { activeRun: manual }, 'tui'), 'terminal');
  assert.equal(queueHold({ ...queue, paused: true }, { activeRun: idle }, 'tui'), 'paused');
  assert.equal(tuiTurnBusy('tui', working), true);
  assert.equal(tuiTurnBusy('tui', { ...working, activity: 'waiting' }), true);
  assert.equal(tuiTurnBusy('tui', idle), false);
  assert.equal(tuiTurnBusy('sdk', working), false);
});
