import { spawn as spawnPty } from 'node-pty';
import type { IPty } from 'node-pty';
import type { Session, TerminalActivity, TerminalWait } from '@cc-desk-tunnel/protocol';
import type { ClaudeOptions } from './claude.ts';
import { cliDefaults, sshPath } from './claude.ts';
import { sessionPrompt } from './session-prompt.ts';
import type { SessionMcpPrompt } from './session-prompt.ts';
import type { Execution } from './device-terms.ts';
import type { SshConnection } from './tunnel.ts';
import { readFileSync } from 'node:fs';
import { expendable } from './memory.ts';
import headless from '@xterm/headless';
import serialize from '@xterm/addon-serialize';
import { pasteText } from './terminal-paste.ts';

// node-pty takes a plain string map, while a process environment may hold undefined entries.
export function definedEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

export function terminalEnvironment(
  options: ClaudeOptions,
  inherited: NodeJS.ProcessEnv = process.env,
  ssh?: SshConnection,
): Record<string, string> {
  const env = { ...cliDefaults, ...definedEnvironment(inherited) };
  // Reuse the private provider configuration as a normal CLI process environment.
  if (options.settingsPath) {
    const settings = JSON.parse(readFileSync(options.settingsPath, 'utf8'));
    if (settings.env && typeof settings.env === 'object')
      for (const [key, value] of Object.entries(settings.env))
        if (typeof value === 'string') env[key] = value;
  }
  const result: Record<string, string> = {
    ...env,
    ...options.environment,
    ...sshPath(ssh, inherited.PATH),
    TERM: 'xterm-256color',
  };
  // The CLI reports what started it from these. A terminal runs the interactive CLI and must never pass for an SDK
  // process, whatever this process inherited.
  for (const name of Object.keys(result))
    if (name === 'CLAUDE_CODE_ENTRYPOINT' || name.startsWith('CLAUDE_AGENT_SDK_'))
      delete result[name];
  return result;
}

type TerminalProcess = Pick<
  IPty,
  'onData' | 'onExit' | 'write' | 'resize' | 'pause' | 'resume' | 'kill' | 'pid'
>;
export type TerminalSpawner = (
  file: string,
  args: string[],
  options: { cwd: string; cols: number; rows: number; env: Record<string, string>; name: string },
) => TerminalProcess;

// A terminal works in the same native session as its session's chat runs: it resumes it, or creates it under the
// session's ID when there is none yet. `settingsPath` replaces the provider's settings, with the terminal's hooks
// added to them.
export function terminalArguments(
  options: ClaudeOptions,
  session: Session,
  {
    resume,
    settingsPath,
    mcpConfigPath,
    mcpPrompt,
    execution,
  }: {
    resume: boolean;
    settingsPath: string;
    mcpConfigPath?: string;
    mcpPrompt?: SessionMcpPrompt;
    execution?: Execution;
  },
) {
  return [
    resume ? '--resume' : '--session-id',
    session.id,
    '--permission-mode',
    session.permissionMode === 'default' ? 'manual' : session.permissionMode,
    '--append-system-prompt',
    sessionPrompt(session.projectPath, session.id, execution, options.help, mcpPrompt),
    ...(options.help ? ['--add-dir', options.help] : []),
    ...((session.model ?? options.model) ? ['--model', session.model ?? options.model!] : []),
    ...(session.effort ? ['--effort', session.effort] : []),
    '--settings',
    settingsPath,
    // Device-local MCP servers coexist with server-side MCPs (never pass --strict-mcp-config).
    ...(mcpConfigPath ? ['--mcp-config', mcpConfigPath] : []),
  ];
}

// What a client may have switched on for the screen it showed before; cleared before another screen is drawn.
const RESET =
  '\x1b[?25h\x1b[?2004l\x1b[?1004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1l\x1b[<u\x1b[>4;0m' +
  '\x1b[?1049l\x1b[0m\x1b[H\x1b[2J\x1b[3J';
// Output is gathered for this long, or up to this much, before it is sent: a CLI redraws its screen in many small
// writes, and one frame for them all is one message, one relay and one render instead of many. VS Code's terminal
// gathers its output the same way.
const GATHER_MS = 5;
const GATHER_LIMIT = 16384;
// Keyboard modes a CLI may switch on that the screen model does not keep: the kitty keyboard protocol and xterm's
// modifyOtherKeys.
const KEYBOARD = /\x1b\[>(\d+)u|\x1b\[<\d*u|\x1b\[>4;(\d+)m/g;

// OSC 7501, the Program Status Protocol (CLI 2.1.295 and later): the CLI asks the terminal whether it shows a
// program's status, and once answered reports each change of what it is doing. The service answers for the terminal
// and reads the reports; the question does not reach the client's terminal, the reports do, for one that shows them.
const PROGRAM_STATUS = /\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const STATUS_SHOWN = '\x1b]7501;?\x1b\\';
// What a report says the CLI is doing: working on a turn, waiting for the user to allow a tool or answer a question,
// or neither (done, stopped, failed, or out of its sign-in). A dialog of its own says nothing of the turn. Only the
// conversation's own report counts; one with an id is a subagent's or a task's.
export function statusFields(report: string) {
  return new Map(
    report.split(':').map((field) => {
      const at = field.indexOf('=');
      return at < 0 ? [field, ''] : [field.slice(0, at), field.slice(at + 1)];
    }),
  );
}
export function programStatus(report: string): TerminalActivity | undefined {
  const fields = statusFields(report);
  if (fields.get('app') !== 'claude-code' || fields.has('id')) return undefined;
  switch (fields.get('state')) {
    case 'working':
      return 'working';
    case 'blocked':
      return ['permission', 'question'].includes(fields.get('kind') ?? '')
        ? 'waiting'
        : fields.get('kind') === 'auth'
          ? 'idle'
          : undefined;
    case 'done':
    case 'idle':
    case 'error':
      return 'idle';
  }
}

// A terminal that keeps running while no client shows it (`screen`) also writes its output to a screen model. A client
// that attaches gets the current screen first, then the live output; one that stops acknowledging for 30 s is
// detached and the CLI goes on. Without a screen the terminal ends then. The screen model, the snapshot and the modes
// it restores follow jiangan-code/cc-desk-tunnel.
export type ProgramReport = { state: string; reason?: TerminalWait };

// Classic 2.1.321/2.1.341 keep the mode at the left below the input rule. Typing can hide
// the shortcut/agent hints or replace the effort hint with an editor hint. Classify the
// whole row instead of comparing its text or just its prefix: completions can replace
// the row or add rows, and even a single dimmed option could consume Enter.
function promptFooter(lines: { raw: string; wrapped: boolean }[]) {
  const row = lines.findIndex(({ raw }) => !!raw);
  if (row < 0 || row > 1 || lines.slice(row + 1).some(({ raw }) => !!raw)) return;
  const line = lines[row]!;
  if (line.wrapped || !/^ {2}\S/.test(line.raw)) return;
  const [status = '', right, extra] = line.raw.slice(2).split(/ {2,}/);
  const [leading = '', ...hints] = status.split(' · ');
  const mode = leading.replace(/ \((?:shift\+tab|meta\+m) to cycle\)$/, '');
  if (
    !/^(?:⏸ (?:manual|plan) mode|⏵⏵ (?:accept edits|auto mode|bypass permissions|don't ask)) on$/.test(
      mode,
    ) ||
    hints.some((hint) => hint !== '? for shortcuts' && hint !== '← for agents') ||
    extra !== undefined ||
    (right !== undefined &&
      !/^(?:[○◐●◉◈] (?:low|medium|high|xhigh|max) · \/effort|ctrl\+g to edit in (?:VS Code|Cursor|IDE|Vim|Neovim|Nano|Emacs|Notepad|Sublime Text|Atom)|ctrl\+y to paste deleted text)$/.test(
        right,
      ))
  )
    return;
  return { row, mode };
}

export class NativeTerminal {
  process: TerminalProcess;
  outstanding = 0;
  paused = false;
  attached = true;
  exited = false;
  closing = false;
  closed: Promise<void>;
  private resolveClosed!: () => void;
  private killTimer?: ReturnType<typeof setTimeout>;
  private ackTimer?: ReturnType<typeof setTimeout>;
  private gathered = '';
  private gatherTimer?: ReturnType<typeof setTimeout>;
  private cols: number;
  private rows: number;
  private data: (text: string, bytes: number) => void;
  private detached?: () => void;
  private screen?: InstanceType<typeof headless.Terminal>;
  private serializer?: InstanceType<typeof serialize.SerializeAddon>;
  // The window title the CLI last set, which the screen's content does not hold.
  private title?: string;
  // Output that arrived while the screen was being captured for an attach; it follows the capture.
  private pending?: string[];
  private kitty = 0;
  private otherKeys = 0;
  private status?: (activity: TerminalActivity) => void;
  private statusTail = '';
  private reported?: TerminalActivity;
  report?: ProgramReport;
  private backgroundTasks = new Set<string>();
  get background() {
    return this.backgroundTasks.size > 0;
  }
  private onReport?: (report?: ProgramReport) => void;
  private revision = 0;
  private readyRevision = -1;
  private delivering = false;
  private interruptedDelivery = false;
  private humanAt = 0;
  private headlessEnded: Promise<void>;
  private endHeadless!: () => void;
  constructor(
    file: string,
    args: string[],
    options: {
      cwd: string;
      cols: number;
      rows: number;
      env: Record<string, string>;
      // Keep a screen model, and on a client's 30 s of silence call `detached` instead of ending.
      screen?: { detached: () => void };
      // Told what the CLI reports it is doing, as it changes (see `programStatus`).
      status?: (activity: TerminalActivity) => void;
      report?: (report?: ProgramReport) => void;
      attached?: boolean;
    },
    data: (text: string, bytes: number) => void,
    exit: (code: number | null) => void | Promise<void>,
    spawn: TerminalSpawner = spawnPty,
  ) {
    const { screen, status, report, attached = true, ...spawnOptions } = options;
    this.attached = attached;
    this.onReport = report;
    this.headlessEnded = new Promise((resolve) => (this.endHeadless = resolve));
    this.status = status;
    this.cols = options.cols;
    this.rows = options.rows;
    this.data = data;
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
    if (screen) {
      this.detached = screen.detached;
      this.screen = new headless.Terminal({
        cols: options.cols,
        rows: options.rows,
        scrollback: 1000,
        allowProposedApi: true,
      });
      this.serializer = new serialize.SerializeAddon();
      this.screen.loadAddon(this.serializer);
      this.screen.onTitleChange((title) => (this.title = title));
      // There is no viewer to answer device-attributes and cursor-position queries during startup.
      this.screen.onData((reply) => {
        if (!this.attached && !this.pending) this.write(reply);
      });
    }
    this.process = spawn(file, args, { ...spawnOptions, name: 'xterm-256color' });
    expendable(this.process.pid);
    this.process.onData((data) => {
      if (this.exited || this.closing) return;
      this.revision++;
      const text = this.status || this.onReport ? this.programStatus(data) : data;
      if (this.screen) {
        this.screen.write(text);
        for (const [, kitty, otherKeys] of text.matchAll(KEYBOARD)) {
          if (otherKeys !== undefined) this.otherKeys = Number(otherKeys);
          else this.kitty = kitty === undefined ? 0 : Number(kitty);
        }
      }
      if (this.pending) this.pending.push(text);
      else if (this.attached) this.gather(text);
    });
    this.process.onExit(({ exitCode }) => {
      this.flush();
      this.exited = true;
      this.endHeadless();
      if (process.platform === 'linux') {
        try {
          process.kill(-this.process.pid, 'SIGKILL');
        } catch {}
      }
      clearTimeout(this.killTimer);
      clearTimeout(this.ackTimer);
      this.screen?.dispose();
      // What the end leads to may take a while, such as recording what the terminal added; closing waits for it.
      void Promise.resolve()
        .then(() => exit(exitCode))
        .catch(() => {})
        .finally(() => this.resolveClosed());
    });
  }
  // Answers the CLI's question of OSC 7501 and reads its reports, a report cut at a chunk's end with the next chunk.
  private programStatus(text: string) {
    const scanned = this.statusTail + text;
    const parts: string[] = [];
    let end = 0;
    for (const match of scanned.matchAll(PROGRAM_STATUS)) {
      parts.push(scanned.slice(end, match.index));
      end = match.index + match[0].length;
      if (match[1] === '?') {
        this.process.write(STATUS_SHOWN);
        continue;
      }
      parts.push(match[0]);
      const fields = statusFields(match[1]);
      if (fields.get('app') !== 'claude-code') continue;
      const state = fields.get('state');
      if (!state) continue;
      const id = fields.get('id');
      if (id !== undefined) {
        if (['done', 'error', 'clear'].includes(state)) this.backgroundTasks.delete(id);
        else this.backgroundTasks.add(id);
        this.onReport?.();
        continue;
      }
      const kind = fields.get('kind');
      const reason =
        state !== 'blocked'
          ? undefined
          : kind === 'permission' || kind === 'question' || kind === 'elicitation'
            ? kind
            : 'unknown_screen';
      const prior = this.report;
      this.report = { state, reason };
      if (prior?.state !== state || prior.reason !== reason) this.onReport?.(this.report);
      const activity = programStatus(match[1]);
      if (activity && activity !== this.reported) {
        this.reported = activity;
        this.status?.(activity);
      }
    }
    const rest = scanned.slice(end);
    const prefix = '\x1b]7501;';
    const open = rest.lastIndexOf(prefix);
    this.statusTail =
      open !== -1 &&
      rest.length - open <= 4096 &&
      !/[\x07]|\x1b\\/.test(rest.slice(open + prefix.length))
        ? rest.slice(open)
        : (Array.from({ length: prefix.length - 1 }, (_, i) =>
            prefix.slice(0, prefix.length - 1 - i),
          ).find((part) => rest.endsWith(part)) ?? '');
    parts.push(rest.slice(0, rest.length - this.statusTail.length));
    return parts.join('');
  }
  private gather(text: string) {
    this.gathered += text;
    if (this.gathered.length >= GATHER_LIMIT) this.flush();
    else this.gatherTimer ??= setTimeout(() => this.flush(), GATHER_MS);
  }
  private flush() {
    clearTimeout(this.gatherTimer);
    this.gatherTimer = undefined;
    const text = this.gathered;
    this.gathered = '';
    if (text) this.send(text);
  }
  private send(text: string) {
    // UTF-16 boundaries stay intact, while each frame is well below the control-frame limit.
    for (let offset = 0; offset < text.length;) {
      let end = Math.min(offset + 16384, text.length);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
      const chunk = text.slice(offset, end);
      const bytes = Buffer.byteLength(chunk, 'utf8');
      this.outstanding += bytes;
      this.data(chunk, bytes);
      offset = end;
    }
    if (this.outstanding >= 128 * 1024 && !this.paused) {
      this.paused = true;
      this.process.pause();
      this.ackTimer = setTimeout(() => {
        if (!this.screen) return void this.close();
        this.detach();
        this.detached?.();
      }, 30000);
    }
  }
  // The CLI runs on unwatched: its output only updates the screen model.
  detach() {
    this.attached = false;
    this.pending = undefined;
    clearTimeout(this.gatherTimer);
    this.gatherTimer = undefined;
    this.gathered = '';
    this.outstanding = 0;
    clearTimeout(this.ackTimer);
    if (this.paused && !this.closing && !this.exited) {
      this.paused = false;
      this.process.resume();
    }
  }
  // Shows the terminal to a client at its size: the current screen, drawn on a cleared one, then the live output.
  async attach(cols: number, rows: number) {
    const screen = this.screen;
    if (!screen || this.exited || this.closing) return;
    this.detach();
    this.resize(cols, rows);
    const pending: string[] = (this.pending = []);
    // Everything written before this point is in the screen when the callback runs.
    await Promise.race([
      new Promise<void>((resolve) => screen.write('', resolve)),
      this.headlessEnded,
    ]);
    // A new owner or a disconnect may have replaced this capture while it waited for the screen.
    if (this.pending !== pending || this.exited || this.closing) return;
    const core = (
      screen as unknown as {
        _core?: {
          coreService?: { isCursorHidden?: boolean };
          coreMouseService?: { activeEncoding?: string };
        };
      }
    )._core;
    const snapshot =
      RESET +
      this.serializer!.serialize({ scrollback: 1000 }) +
      (core?.coreMouseService?.activeEncoding === 'SGR' ? '\x1b[?1006h' : '') +
      (this.kitty ? `\x1b[>${this.kitty}u` : '') +
      (this.otherKeys ? `\x1b[>4;${this.otherKeys}m` : '') +
      (core?.coreService?.isCursorHidden ? '\x1b[?25l' : '') +
      // A window that showed something else meanwhile, such as that it was reconnecting, is named again.
      (this.title === undefined ? '' : `\x1b]0;${this.title}\x07`);
    this.pending = undefined;
    this.attached = true;
    this.send(snapshot + pending.join(''));
  }
  write(text: string) {
    if (!this.exited && !this.closing) this.process.write(text);
  }
  // Hold human input outside the transaction. Do not replay a keystroke into a screen the user did not see.
  input(text: string) {
    if (this.delivering) {
      if (!/^\x1b\[[IO]$/.test(text)) {
        this.humanAt = Date.now();
        this.interruptedDelivery = true;
      }
      return false;
    }
    if (!this.live) return false;
    if (!/^\x1b\[[IO]$/.test(text)) this.humanAt = Date.now();
    this.revision++;
    this.write(text);
    return true;
  }

  get live() {
    return !this.closing && !this.exited;
  }

  get idleReported() {
    return this.report?.state === 'idle' || this.report?.state === 'done';
  }

  // The caller also checks hook and session state. The screen's output and OSC must agree, and no
  // unparsed output, human input or resize may have arrived since the final observation.
  async ready() {
    if (!this.live || this.paused || !this.idleReported || Date.now() - this.humanAt < 150)
      return false;
    const revision = this.revision;
    const prompt = await this.prompt();
    if (
      !prompt?.empty ||
      !prompt.cursorAtEnd ||
      !this.live ||
      this.paused ||
      revision !== this.revision ||
      !this.idleReported
    )
      return false;
    this.readyRevision = revision;
    return true;
  }

  get stillReady() {
    return this.live && !this.paused && this.idleReported && this.readyRevision === this.revision;
  }

  async deliver(
    text: string,
    gate: () => boolean,
    wrote: () => void = () => {},
  ): Promise<'unready' | 'pasted' | 'written'> {
    if (this.delivering) return 'unready';
    this.delivering = true;
    this.interruptedDelivery = false;
    try {
      if (!(await this.ready()) || !this.stillReady || this.interruptedDelivery || !gate())
        return 'unready';
      const before = this.readPrompt();
      const clean = pasteText(text);
      if (!before || !clean.trim()) return 'unready';
      // Even a single letter is pasted, never typed as a menu shortcut. A CLI without
      // bracketed-paste support must be operated by the human.
      if (!this.screen?.modes.bracketedPasteMode) return 'unready';
      // Record the irreversible boundary before the first write. Even a failed write may have
      // partly reached the CLI. The caller never retries after this point.
      wrote();
      this.write(`\x1b[200~${clean}\x1b[201~`);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const revision = this.revision;
      const after = await this.prompt();
      if (
        !this.live ||
        this.paused ||
        revision !== this.revision ||
        !this.idleReported ||
        !this.screen?.modes.bracketedPasteMode ||
        this.interruptedDelivery ||
        !gate() ||
        !after?.cursorAtEnd ||
        after.text !== clean ||
        after.footer.row !== before.footer.row ||
        after.footer.mode !== before.footer.mode
      )
        return 'pasted';
      this.write('\r');
      return 'written';
    } finally {
      this.delivering = false;
    }
  }

  // Whether the classic CLI shows its prompt, empty, so that what is entered goes to it: the input
  // between two rules across the screen, its first line begun with ❯ and nothing typed, a dimmed hint aside. A menu,
  // a picker, a search, the transcript or the shell's ! take the prompt's place, and what is entered goes to them:
  // the model picker sets the model on Enter. The CLI does not report these. Without a screen model it is not known.
  async atPrompt(): Promise<boolean | undefined> {
    return (await this.prompt())?.empty ?? (this.screen && this.live ? false : undefined);
  }

  private async prompt() {
    const screen = this.screen;
    if (!screen || !this.live) return undefined;
    await Promise.race([
      new Promise<void>((resolve) => screen.write('', resolve)),
      this.headlessEnded,
    ]);
    if (!this.live) return undefined;
    return this.readPrompt();
  }

  private readPrompt() {
    const screen = this.screen;
    if (!screen || !this.live) return undefined;
    const buffer = screen.buffer.active;
    if (buffer.type !== 'normal') return undefined;
    const cell = buffer.getNullCell();
    const lines: { text: string; raw: string; wrapped: boolean; end: number }[] = [];
    for (let y = buffer.viewportY; y < buffer.viewportY + screen.rows; y++) {
      const line = buffer.getLine(y);
      let text = '';
      let end = 0;
      for (let x = 0; line && x < screen.cols; x++) {
        const at = line.getCell(x, cell);
        if (at && at.getWidth() !== 0) {
          const chars = at.isDim() ? ' ' : at.getChars() || ' ';
          text += chars;
          if (chars.trim()) end = x + at.getWidth();
        }
      }
      lines.push({
        text: text.trimEnd(),
        raw: line?.translateToString(true).trimEnd() ?? '',
        wrapped: !!line?.isWrapped,
        end,
      });
    }
    const rules = lines.flatMap(({ text }, at) =>
      text.length >= screen.cols / 2 && /^─+$/.test(text) ? [at] : [],
    );
    const [top, bottom] = rules.slice(-2);
    if (top === undefined || bottom === undefined || bottom - top < 2) return undefined;
    const [first, ...more] = lines.slice(top + 1, bottom);
    if (!first || !/^❯([ \u00a0]|$)/.test(first.text)) return undefined;
    const footer = promptFooter(lines.slice(bottom + 1));
    if (!footer) return undefined;
    let text = first.text.slice(2);
    for (const line of more) {
      if (line.wrapped) text += line.text;
      else {
        // Explicit newlines in the classic input align under its text, not under ❯.
        // Strip exactly that two-cell gutter, preserving any indentation in the paste.
        if (line.text && !/^[ \u00a0]{2}/.test(line.text)) return undefined;
        text += '\n' + line.text.slice(2);
      }
    }
    return {
      text,
      empty: !text.trim(),
      cursorAtEnd:
        buffer.baseY + buffer.cursorY - buffer.viewportY === bottom - 1 &&
        (text ? buffer.cursorX === lines[bottom - 1]?.end : buffer.cursorX === 2),
      footer,
    };
  }
  resize(cols: number, rows: number) {
    if (!this.exited && !this.closing && (this.cols !== cols || this.rows !== rows)) {
      this.revision++;
      this.cols = cols;
      this.rows = rows;
      this.process.resize(cols, rows);
      this.screen?.resize(cols, rows);
    }
  }
  acknowledge(bytes: number) {
    // After a detach, acknowledgments of what was sent before it may still arrive; they count for nothing.
    if (bytes > this.outstanding && !this.screen)
      throw new Error('Invalid terminal acknowledgment');
    this.outstanding = Math.max(0, this.outstanding - bytes);
    if (this.paused && this.outstanding < 32 * 1024 && !this.closing) {
      this.paused = false;
      clearTimeout(this.ackTimer);
      this.process.resume();
    }
  }
  close() {
    if (this.exited || this.closing) return this.closed;
    this.flush();
    this.closing = true;
    this.endHeadless();
    clearTimeout(this.ackTimer);
    if (this.paused) this.process.resume();
    // forkpty starts a separate process group; clean descendants as well as the foreground CLI.
    try {
      if (process.platform === 'linux') process.kill(-this.process.pid, 'SIGTERM');
      else this.process.kill();
    } catch {
      try {
        this.process.kill();
      } catch {}
    }
    this.killTimer = setTimeout(() => {
      try {
        if (process.platform === 'linux') process.kill(-this.process.pid, 'SIGKILL');
        else this.process.kill();
      } catch {}
    }, 2000);
    return this.closed;
  }
}
