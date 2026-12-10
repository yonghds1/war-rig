import { execFile, spawn } from 'node:child_process';
import { isWsl } from '../../core/clipboard.js';

type Writer = [string, string[]];

function writeLocal([file, args]: Writer, text: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['pipe', 'ignore', 'ignore'], timeout: 3000, windowsHide: true });
    child.stdin.on('error', reject);
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`${file} 写入失败`)));
    child.stdin.end(text, 'utf8');
  });
}

export async function copyText(text: string, output: NodeJS.WriteStream = process.stdout): Promise<'local' | 'terminal'> {
  const writers: Writer[] = [];
  if (!process.env.SSH_CONNECTION && !process.env.SSH_TTY) {
    if (process.platform === 'win32' || isWsl()) {
      writers.push(['powershell.exe', ['-NoProfile', '-NonInteractive', '-Sta', '-Command',
        '[Console]::InputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.Clipboard]::SetText([Console]::In.ReadToEnd())']]);
    } else if (process.platform === 'darwin') writers.push(['pbcopy', []]);
    else {
      if (process.env.WAYLAND_DISPLAY) writers.push(['wl-copy', []]);
      if (process.env.DISPLAY) writers.push(['xclip', ['-selection', 'clipboard', '-in']]);
    }
  }
  for (const writer of writers) {
    try { await writeLocal(writer, text); return 'local'; } catch { /* Try the next available backend. */ }
  }
  if (!output.isTTY || Buffer.byteLength(text) > 74_000) throw new Error('没有可用的系统剪贴板，或文本超出终端复制限制；可关闭鼠标操作后原生拖选。');
  const sequence = `\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`;
  const frame = process.env.TMUX ? `\x1bPtmux;${sequence.replaceAll('\x1b', '\x1b\x1b')}\x1b\\` : sequence;
  await new Promise<void>((resolve, reject) => output.write(frame, error => error ? reject(error) : resolve()));
  return 'terminal';
}

export async function pasteText(): Promise<string> {
  const readers: Writer[] = [];
  if (!process.env.SSH_CONNECTION && !process.env.SSH_TTY) {
    if (process.platform === 'win32' || isWsl()) readers.push(['powershell.exe', ['-NoProfile', '-NonInteractive', '-Sta', '-Command',
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Write((Get-Clipboard -Raw))']]);
    else if (process.platform === 'darwin') readers.push(['pbpaste', []]);
    else {
      if (process.env.WAYLAND_DISPLAY) readers.push(['wl-paste', ['--no-newline']]);
      if (process.env.DISPLAY) readers.push(['xclip', ['-selection', 'clipboard', '-out']]);
    }
  }
  for (const [file, args] of readers) {
    try {
      return await new Promise<string>((resolve, reject) => execFile(file, args, { timeout: 3000, maxBuffer: 1_000_000, encoding: 'utf8', windowsHide: true },
        (error, stdout) => error ? reject(error) : resolve(stdout)));
    } catch { /* Try the next available backend. */ }
  }
  throw new Error('无法读取系统剪贴板，请使用终端原生粘贴');
}
