import xterm from '@xterm/headless';
import type termkit from 'terminal-kit';
import type { Workspace } from '../../sandbox/types.js';
import { openTerminal, type TerminalConnection } from '../../sandbox/terminal.js';

export class SandboxTerminalView {
  readonly terminal = new xterm.Terminal({ cols: 80, rows: 20, scrollback: 2000, allowProposedApi: true });
  state = '正在连接';
  running = false;
  connecting = false;
  cursorVisible = true;
  private started?: Promise<void>;
  private connection?: TerminalConnection;
  private closed = false;
  private queued = 0;
  private scroll = 0;
  constructor(readonly ws: Workspace, private changed: () => void) {
    this.terminal.onData(data => this.connection?.write(data));
    // Never allow child OSC clipboard operations to reach the outer terminal.
    this.terminal.parser.registerOscHandler(52, () => true);
    const cursor = (visible: boolean) => (params: (number | number[])[]) => {
      if (params.includes(25)) this.cursorVisible = visible;
      return false;
    };
    this.terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, cursor(true));
    this.terminal.parser.registerCsiHandler({ prefix: '?', final: 'l' }, cursor(false));
  }
  start() { return this.started ??= this.connect(); }
  private async connect() {
    this.connecting = true;
    try {
      const connection = await openTerminal(this.ws, { cols: this.terminal.cols, rows: this.terminal.rows }, data => {
        if (this.closed) return;
        this.queued += data.length;
        if (this.queued > 256 * 1024) this.connection?.pause();
        this.terminal.write(data, () => {
          if (this.closed) return;
          this.queued -= data.length;
          if (this.queued < 64 * 1024) this.connection?.resume();
          this.changed();
        });
      }, code => { this.running = false; this.state = `会话已退出 (${code}) · Ctrl+] 返回`; this.changed(); });
      if (this.closed) { await connection.close(); return; }
      this.connection = connection;
      this.state = '已连接';
      this.running = true;
    } catch (error) { this.state = error instanceof Error ? error.message : String(error); }
    this.connecting = false;
    this.changed();
  }
  input(data: string) {
    this.scroll = 0;
    if (this.terminal.modes.applicationCursorKeysMode) data = data.replace(/\x1b\[([ABCDHF])/g, '\x1bO$1');
    this.connection?.write(data);
  }
  paste(data: string) {
    this.connection?.write(this.terminal.modes.bracketedPasteMode ? `\x1b[200~${data}\x1b[201~` : data);
  }
  page(amount: number) { this.scroll = Math.max(0, Math.min(this.terminal.buffer.active.baseY, this.scroll + amount)); this.changed(); }
  resize(cols: number, rows: number) {
    cols = Math.max(2, cols); rows = Math.max(1, rows);
    if (cols === this.terminal.cols && rows === this.terminal.rows) return;
    this.terminal.resize(cols, rows); this.connection?.resize(cols, rows);
  }
  draw(screen: InstanceType<typeof termkit.ScreenBuffer>, top: number) {
    const buffer = this.terminal.buffer.active;
    const start = Math.max(0, buffer.baseY - this.scroll);
    const color = (rgb: boolean, n: number) => rgb ? 16 + 36 * Math.round((n >> 16 & 255) / 51) + 6 * Math.round((n >> 8 & 255) / 51) + Math.round((n & 255) / 51) : n;
    for (let y = 0; y < this.terminal.rows; y++) {
      const line = buffer.getLine(start + y);
      for (let x = 0; x < this.terminal.cols; x++) {
        const cell = line?.getCell(x);
        if (!cell || cell.getWidth() === 0) continue;
        screen.put({ x, y: top + y, wrap: false, dx: 1, dy: 0, attr: {
          ...(cell.isFgDefault() ? { defaultColor: true } : { color: color(cell.isFgRGB(), cell.getFgColor()) }),
          ...(cell.isBgDefault() ? { bgDefaultColor: true } : { bgColor: color(cell.isBgRGB(), cell.getBgColor()) }),
          bold: !!cell.isBold(), italic: !!cell.isItalic(), underline: !!cell.isUnderline(), inverse: !!cell.isInverse(), dim: !!cell.isDim(),
        } }, cell.isInvisible() ? ' ' : cell.getChars() || ' ');
      }
    }
    return { x: buffer.cursorX, y: top + buffer.cursorY };
  }
  async close() {
    this.closed = true;
    this.running = false;
    try { await this.started; await this.connection?.close(); } finally { this.terminal.dispose(); }
  }
}
