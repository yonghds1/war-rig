import { spawn } from 'node:child_process';
import type { IncomingAttachment } from '../core/attachments.js';
import { parseInteractiveInput } from '../core/attachments.js';
import { readClipboardImage } from '../core/clipboard.js';
import type { ReplyCapability } from '../sdk/channel.js';

// 输入层只表达意图，执行由宿主决定。
export type Intent =
  | { kind: 'send'; chat: string; text: string; attachments?: IncomingAttachment[]; channelId?: string; reply?: ReplyCapability }
  | { kind: 'host-command'; command: string }
  | { kind: 'resume'; id?: string; error?: string }
  | { kind: 'model'; id?: string }
  | { kind: 'status' }
  | { kind: 'help' };

export function parseLine(raw: string): Intent | undefined {
  const trimmed = raw.trim();
  if (trimmed.startsWith('!')) {
    const command = trimmed.slice(1).trim();
    return command ? { kind: 'host-command', command } : undefined;
  }
  if (/^\/resume(?:\s|$)/u.test(trimmed)) {
    const args = trimmed.split(/\s+/u).slice(1);
    if (args.length === 2 && args[0] === '--preview' && !args[1].startsWith('-')) return { kind: 'resume', id: args.join(' ') };
    return args.length > 1 || args[0] === '--preview' ? { kind: 'resume', error: '用法：/resume [会话编号 | --last | --preview 会话编号]' } : { kind: 'resume', ...(args[0] ? { id: args[0] } : {}) };
  }
  if (/^\/model(?:\s|$)/u.test(trimmed)) return { kind: 'model', ...(trimmed.slice(6).trim() ? { id: trimmed.slice(6).trim() } : {}) };
  if (trimmed === '/help') return { kind: 'help' };
  if (trimmed === '/status') return { kind: 'status' };
  return undefined;
}

export type HostCommandResult = { output: string; code: number | null; signal?: string };

export function runHostCommand(command: string, cwd: string, signal: AbortSignal): Promise<HostCommandResult> {
  return new Promise(resolve => {
    const child = spawn(process.env.SHELL || 'bash', ['-lc', command], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const append = (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-16000); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => child.kill('SIGTERM'), 60_000);
    const onAbort = () => child.kill('SIGTERM');
    signal.addEventListener('abort', onAbort, { once: true });
    child.once('close', (code, sig) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve({ output: output.trimEnd(), code: code ?? (sig ? -1 : 0), ...(sig ? { signal: sig } : {}) });
    });
    child.once('error', err => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve({ output: `[命令执行失败] ${err.message}`, code: -1 });
    });
  });
}

export type ParsedInput =
  | { kind: 'command'; intent: Intent }
  | { kind: 'text'; text: string; attachments?: IncomingAttachment[]; paste?: boolean }
  | { kind: 'image'; attachment: IncomingAttachment }
  | { kind: 'error'; message: string }
  | undefined;

// 把一行原始输入解析为可执行意图；纯文本交给调用方发送。
export async function interpret(raw: string, staged: IncomingAttachment[]): Promise<ParsedInput> {
  const intent = parseLine(raw);
  if (intent) return { kind: 'command', intent };
  if (raw.trim() === '!') {
    return { kind: 'error', message: '用法：!<宿主机命令>，例如 !docker ps' };
  }
  const parsed = parseInteractiveInput(raw);
  const carried = staged.splice(0);
  if (parsed.paste) {
    try {
      const data = await readClipboardImage();
      return { kind: 'text', text: parsed.text, attachments: [...carried, { kind: 'image', data }] };
    } catch (error) {
      return { kind: 'error', message: `读取剪贴板图片失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const attachments = [...carried, ...(parsed.attachments ?? [])];
  return { kind: 'text', text: parsed.text, ...(attachments.length ? { attachments } : {}) };
}

// 剪贴板图片快捷键的独立入口，供 TUI 与 Console 共用。
export async function readPastedImage(): Promise<{ kind: 'image'; attachment: IncomingAttachment } | { kind: 'error'; message: string }> {
  try {
    return { kind: 'image', attachment: { kind: 'image', data: await readClipboardImage() } };
  } catch (error) {
    return { kind: 'error', message: `读取剪贴板图片失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

export type LineLoop = { dispose: () => void };

// 交互终端 80ms 合并连续行，避免粘贴内容被拆成多次提交；非交互保持逐行。
export function attachLineInput(input: { on: (event: 'line', cb: (line: string) => void) => unknown }, terminal: boolean, handler: (raw: string) => void): LineLoop {
  let buffer: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  input.on('line', line => {
    if (!terminal) { handler(line); return; }
    buffer.push(line);
    clearTimeout(timer);
    timer = setTimeout(() => handler(buffer.splice(0).join('\n')), 80);
  });
  return { dispose: () => clearTimeout(timer) };
}
