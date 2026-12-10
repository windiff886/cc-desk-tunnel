import type { ProxyClient, TerminalMessage } from './client.ts';
import { t } from './i18n.ts';

export type TerminalSize = { cols: number; rows: number };
export type TerminalLink = {
  kind:
    'opening' | 'attached' | 'reconnecting' | 'held' | 'stalled' | 'detached' | 'ended' | 'error';
  by?: string;
  exitCode?: number | null;
  error?: string;
  closing?: boolean;
};

type Attachment = {
  terminalId: string;
  managed?: boolean;
  size: TerminalSize;
  bytes: number;
  timer?: ReturnType<typeof setTimeout>;
  closing?: boolean;
};
type View = {
  size: () => TerminalSize;
  write: (data: string, done?: () => void) => void;
  changed: (link: TerminalLink) => void;
};

// The renderer stays subscribed when collapsed. The attachment, unlike its terminal ID, changes on reconnect.
export class TerminalRelay {
  private client: ProxyClient;
  private sessionId: string;
  private view: View;
  private connectionId: string | null;
  private attachment?: Attachment;
  private attempt?: { terminalId?: string; size: TerminalSize };
  private resumeId?: string;
  private unsubscribe: () => void;
  private unlisten: () => void;

  constructor(client: ProxyClient, sessionId: string, view: View) {
    this.client = client;
    this.sessionId = sessionId;
    this.view = view;
    this.connectionId = client.state.connectionId;
    this.unlisten = client.onTerminal((frame) => this.receive(frame));
    this.unsubscribe = client.subscribe(() => this.connectionChanged());
  }

  get attached() {
    return !!this.attachment;
  }

  async open(terminalId?: string, takeover = false) {
    if (this.attachment || this.attempt) return;
    if (!this.connectionId) {
      this.resumeId = terminalId;
      this.view.changed(
        terminalId
          ? { kind: 'reconnecting' }
          : { kind: 'error', error: t('connection:notConnected') },
      );
      return;
    }
    const attempt = { terminalId, size: this.view.size() };
    this.attempt = attempt;
    this.view.changed({ kind: 'opening' });
    try {
      await this.client.request({
        type: 'terminal.open',
        sessionId: this.sessionId,
        terminalId,
        takeover,
        ...attempt.size,
      });
    } catch (error) {
      if (this.attempt !== attempt) return;
      this.attempt = undefined;
      const code = (error as { code?: string }).code;
      this.view.changed(
        code === 'terminal_held'
          ? { kind: 'held' }
          : code === 'terminal_inactive'
            ? { kind: 'ended' }
            : { kind: 'error', error: (error as Error).message },
      );
    }
  }

  private receive(frame: TerminalMessage) {
    if (!this.connectionId || frame.sessionId !== this.sessionId) return;
    if (frame.type === 'terminal.opened') {
      // A reply arriving after request timeout still made this connection the owner; take and ACK its screen.
      const size = this.attempt?.size;
      this.attempt = undefined;
      this.clearAttachment();
      this.attachment = {
        terminalId: frame.terminalId,
        managed: frame.managed,
        size: size ?? this.view.size(),
        bytes: 0,
      };
      this.view.write('\x1bc');
      this.resize();
      this.view.changed({ kind: 'attached' });
      return;
    }
    const attachment = this.attachment;
    if (!attachment || frame.terminalId !== attachment.terminalId) return;
    if (frame.type === 'terminal.data') {
      this.view.write(frame.data, () => {
        if (this.attachment !== attachment) return;
        attachment.bytes += frame.bytes;
        if (attachment.bytes >= 16 * 1024) this.acknowledge(attachment);
        else attachment.timer ??= setTimeout(() => this.acknowledge(attachment), 20);
      });
      return;
    }
    this.clearAttachment();
    if (frame.type === 'terminal.detached')
      this.view.changed({
        kind: frame.reason === 'taken' ? 'held' : 'stalled',
        by: frame.by?.name,
      });
    else this.view.changed({ kind: 'ended', exitCode: frame.exitCode, by: frame.by?.name });
  }

  private connectionChanged() {
    const id = this.client.state.connectionId;
    if (id === this.connectionId) return;
    this.connectionId = id;
    if (this.attachment || this.attempt) {
      this.resumeId = this.attachment?.terminalId ?? this.attempt?.terminalId;
      this.clearAttachment();
      this.attempt = undefined;
      this.view.changed(
        this.resumeId
          ? { kind: 'reconnecting' }
          : { kind: 'error', error: t('connection:interrupted.request') },
      );
    }
    if (id && this.resumeId) {
      const terminalId = this.resumeId;
      this.resumeId = undefined;
      void this.open(terminalId);
    }
  }

  private acknowledge(attachment: Attachment) {
    clearTimeout(attachment.timer);
    attachment.timer = undefined;
    this.client.terminalControl({
      type: 'terminal.ack',
      sessionId: this.sessionId,
      terminalId: attachment.terminalId,
      bytes: attachment.bytes,
    });
    attachment.bytes = 0;
  }

  input(data: string) {
    const attachment = this.attachment;
    if (!attachment || attachment.closing) return;
    for (let offset = 0; offset < data.length;) {
      let end = Math.min(offset + 4096, data.length);
      const last = data.charCodeAt(end - 1);
      if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
      this.client.terminalControl({
        type: 'terminal.input',
        sessionId: this.sessionId,
        terminalId: attachment.terminalId,
        data: data.slice(offset, end),
      });
      offset = end;
    }
  }

  resize() {
    const attachment = this.attachment;
    if (!attachment) return;
    const size = this.view.size();
    if (size.cols === attachment.size.cols && size.rows === attachment.size.rows) return;
    attachment.size = size;
    this.client.terminalControl({
      type: 'terminal.resize',
      sessionId: this.sessionId,
      terminalId: attachment.terminalId,
      ...size,
    });
  }

  async close() {
    const attachment = this.attachment;
    if (!attachment || attachment.closing) return;
    attachment.closing = true;
    this.view.changed({ kind: 'attached', closing: true });
    try {
      await this.client.request({
        type: 'terminal.close',
        sessionId: this.sessionId,
        terminalId: attachment.terminalId,
      });
      if (this.attachment !== attachment) return;
      this.clearAttachment();
      this.view.changed({ kind: 'ended' });
    } catch (error) {
      if (this.attachment !== attachment) return;
      attachment.closing = false;
      this.view.changed({ kind: 'attached', error: (error as Error).message });
    }
  }

  detach() {
    const attachment = this.attachment;
    if (!attachment?.managed || attachment.closing) return;
    this.client.terminalControl({
      type: 'terminal.detach',
      sessionId: this.sessionId,
      terminalId: attachment.terminalId,
    });
    this.clearAttachment();
    this.view.changed({ kind: 'detached' });
  }

  private clearAttachment() {
    clearTimeout(this.attachment?.timer);
    this.attachment = undefined;
  }

  dispose() {
    this.detach();
    this.unsubscribe();
    this.unlisten();
    this.attempt = undefined;
    this.clearAttachment();
  }
}
