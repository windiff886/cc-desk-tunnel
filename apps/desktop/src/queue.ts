import type { MessageQueue, RuntimeMode, Session } from '@cc-desk-tunnel/protocol';

// Why the session's queue sends nothing yet, where that is not plain to see: paused, until the user goes on; a
// terminal of ccdt holds the session, after which it pauses; background tasks still run, and the run with them. A
// queue behind a turn under way says nothing.
export function queueHold(queue: MessageQueue, session: Session, runtime: RuntimeMode = 'sdk') {
  if (queue.paused) return 'paused';
  if (
    session.activeRun?.surface === 'terminal' &&
    (runtime === 'sdk' || !session.activeRun.managedTerminal)
  )
    return 'terminal';
  if (session.activeRun?.waiting === 'background') return 'background';
  return undefined;
}

export function tuiTurnBusy(runtime: RuntimeMode, run: Session['activeRun']) {
  return runtime === 'tui' && !!run && (run.surface !== 'terminal' || run.activity !== 'idle');
}
