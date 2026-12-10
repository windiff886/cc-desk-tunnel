import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { ChevronDown, ChevronUp, SquareTerminal, X } from 'lucide-react';
import type { Session } from '@cc-desk-tunnel/protocol';
import type { ProxyClient } from './client.ts';
import { useT } from './i18n.ts';
import { terminalState } from './RunStatus.tsx';
import { TerminalRelay } from './terminalRelay.ts';
import type { TerminalLink } from './terminalRelay.ts';
import { IconButton } from './ui.tsx';
import '@xterm/xterm/css/xterm.css';

export default function NativeTerminal({
  client,
  sessionId,
  request,
  run,
  dock,
  expanded,
  connected,
  toggle,
}: {
  client: ProxyClient;
  sessionId: string;
  request: { terminalId?: string; focus: boolean };
  run: Session['activeRun'];
  dock: HTMLDivElement | null;
  expanded: boolean;
  connected: boolean;
  toggle: () => void;
}) {
  const t = useT();
  const [draftError, setDraftError] = useState(false);
  const [link, setLink] = useState<TerminalLink>({ kind: 'opening' });
  const [panel] = useState(() => document.createElement('div'));
  const parking = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const xterm = useRef<Terminal | null>(null);
  const relay = useRef<TerminalRelay | null>(null);
  const focus = useRef(false);
  const title = t('session:terminal.panel.title');

  // Move the same panel, rather than remounting the renderer when the conversation is left.
  useLayoutEffect(() => {
    if (!expanded || !dock) xterm.current?.blur();
    const destination = dock ?? parking.current;
    if (destination && panel.parentNode !== destination) destination.append(panel);
  }, [dock, expanded, panel]);
  useLayoutEffect(() => () => panel.remove(), [panel]);

  useEffect(() => {
    const element = host.current!;
    const terminal = new Terminal({
      fontFamily: getComputedStyle(element).getPropertyValue('--font-mono').trim(),
      fontSize: 13,
      cursorBlink: true,
      scrollback: 2000,
      theme: { background: '#18191c', foreground: '#e2e5e9', cursor: '#a8d8be' },
    });
    xterm.current = terminal;
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    // Keep the DOM renderer as the fallback on systems with no WebGL or a lost context.
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      terminal.loadAddon(webgl);
    } catch {}

    const resize = () => {
      if (!element.clientWidth || !element.clientHeight) return;
      const size = fit.proposeDimensions();
      if (!size) return;
      terminal.resize(
        Math.min(400, Math.max(20, size.cols)),
        Math.min(160, Math.max(5, size.rows)),
      );
      relay.current?.resize();
    };
    const mac = navigator.platform.startsWith('Mac');
    terminal.attachCustomKeyEventHandler(
      (event) =>
        !(
          ((mac ? event.metaKey : event.ctrlKey) && event.key.toLowerCase() === 'v') ||
          (event.shiftKey && event.key === 'Insert')
        ),
    );
    // Let xterm handle the key (and the browser's paste event), but not the page's shortcuts.
    const stopKey = (event: KeyboardEvent) => event.stopPropagation();
    element.addEventListener('keydown', stopKey);
    relay.current = new TerminalRelay(client, sessionId, {
      size: () => ({ cols: terminal.cols, rows: terminal.rows }),
      write: (data, done) => terminal.write(data, done),
      changed: (next) => {
        setLink(next);
        if (next.kind === 'attached' && focus.current) {
          requestAnimationFrame(() => {
            if (xterm.current === terminal && element.clientHeight) terminal.focus();
          });
        }
        if (next.kind !== 'opening') focus.current = false;
      },
    });
    const current = relay.current;
    const input = terminal.onData((data) => current.input(data));
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    return () => {
      observer.disconnect();
      element.removeEventListener('keydown', stopKey);
      input.dispose();
      current.dispose();
      relay.current = null;
      xterm.current = null;
      terminal.dispose();
    };
  }, [client, sessionId]);
  useEffect(() => xterm.current?.textarea?.setAttribute('aria-label', title), [title]);
  useEffect(() => {
    // React's development effect check must not open a throwaway PTY.
    let current = true;
    queueMicrotask(() => {
      if (!current || !relay.current || !expanded || !dock) return;
      if (relay.current.attached && request.focus) xterm.current?.focus();
      else {
        focus.current = request.focus;
        void relay.current.open(run?.surface === 'terminal' ? run.id : request.terminalId);
      }
    });
    return () => {
      current = false;
    };
  }, [client, sessionId, request, expanded, dock]);
  useEffect(() => {
    if (link.kind === 'attached' && (!expanded || !dock)) relay.current?.detach();
  }, [link.kind, expanded, dock]);

  const activity =
    run?.surface !== 'terminal'
      ? null
      : run.activity === 'idle'
        ? t('session:terminal.panel.idle')
        : run.terminalWait
          ? t(`session:terminal.panel.${run.terminalWait}`)
          : terminalState(t, run.activity);
  const draft = run?.surface === 'terminal' ? run.terminalDraft : undefined;
  const activeId = run?.surface === 'terminal' ? run.id : undefined;
  // A terminal held elsewhere can end without sending this connection a terminal.closed frame.
  const kind = !activeId && (link.kind === 'held' || link.kind === 'stalled') ? 'ended' : link.kind;
  const heldBy = run?.connectionId !== client.state.connectionId ? run?.holder : undefined;
  const holder = heldBy ?? link.by;
  const status =
    kind === 'held'
      ? holder
        ? t('session:terminal.panel.heldBy', { holder })
        : t('session:terminal.panel.held')
      : kind === 'ended' && link.exitCode != null
        ? t('session:terminal.panel.exited', { code: link.exitCode })
        : kind === 'attached'
          ? (activity ?? t('session:terminal.open'))
          : t(`session:terminal.panel.${kind}`);
  const showScreen = expanded && ['attached', 'opening', 'reconnecting'].includes(kind);
  const retry = kind === 'stalled' || kind === 'ended' || kind === 'error';
  function open(takeover: boolean) {
    const id = activeId;
    if (takeover && !id) return;
    focus.current = true;
    void relay.current?.open(id, takeover);
  }

  async function discardDraft() {
    if (!activeId || !draft) return;
    setDraftError(false);
    try {
      await client.request({
        type: 'terminal.draft.discard',
        sessionId,
        terminalId: activeId,
        deliveryId: draft.requestId,
      });
    } catch {
      setDraftError(true);
    }
  }

  return (
    <>
      <div ref={parking} hidden />
      {createPortal(
        <section className="native-terminal" aria-label={title}>
          <header>
            <SquareTerminal aria-hidden="true" />
            <span className="terminal-panel-status" role="status">
              <strong>{title}</strong>
              <span>{status}</span>
              {kind !== 'attached' && activity && <span>{activity}</span>}
            </span>
            {expanded && kind === 'held' && (
              <button
                className="button secondary"
                type="button"
                disabled={!connected || !activeId}
                onClick={() => open(true)}
              >
                {t('session:terminal.panel.takeover')}
              </button>
            )}
            {expanded && retry && (
              <button
                className="button secondary"
                type="button"
                disabled={!connected}
                onClick={() => open(false)}
              >
                {t('session:terminal.panel.retry')}
              </button>
            )}
            <IconButton
              title={t(
                expanded ? 'session:terminal.panel.collapse' : 'session:terminal.panel.expand',
              )}
              onClick={toggle}
            >
              {expanded ? <ChevronUp /> : <ChevronDown />}
            </IconButton>
            {link.kind === 'attached' && (
              <IconButton
                title={t('session:terminal.panel.close')}
                disabled={!connected || link.closing}
                onClick={() => void relay.current?.close()}
              >
                <X />
              </IconButton>
            )}
          </header>
          {expanded && link.error && <p role="alert">{link.error}</p>}
          {expanded && draft && (
            <div className="terminal-draft" role="status">
              {run?.terminalWait !== 'runtime_switching' && (
                <p className="terminal-draft-note">
                  {t(
                    draft.manual
                      ? 'session:terminal.panel.manualDraft'
                      : 'session:terminal.panel.pendingDraft',
                  )}
                </p>
              )}
              <p className="terminal-draft-text">{draft.preview}</p>
              <button
                className="button secondary"
                type="button"
                disabled={!connected}
                onClick={() => void discardDraft()}
              >
                {t('session:terminal.panel.discardDraft')}
              </button>
              {draftError && <p role="alert">{t('session:terminal.panel.discardFailed')}</p>}
            </div>
          )}
          <div className="terminal-host" ref={host} hidden={!showScreen} />
        </section>,
        panel,
      )}
    </>
  );
}
