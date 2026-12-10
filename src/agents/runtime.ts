import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

export type Provider = 'codex' | 'claude';

export interface AgentImage {
  path: string;
  hostPath: string;
  mimeType: string;
}

export interface AgentRequest {
  provider: Provider;
  executable?: string;
  cwd: string;
  prompt: string;
  images?: AgentImage[];
  sessionId?: string;
  forkSession?: boolean;
  signal?: AbortSignal;
  options?: string[];
  launcher?: string[];
  env?: NodeJS.ProcessEnv;
  onTextDelta?: (text: string) => void;
  onModel?: (model: string) => void;
  onSessionId?: (id: string) => void;
}

export function agentArgs(provider: Provider, sessionId?: string, hasImages = false): string[] {
  if (provider === 'codex') {
    return sessionId ? ['exec', 'resume', '--skip-git-repo-check', '--json', sessionId, '-'] : ['exec', '--skip-git-repo-check', '--json', '-'];
  }
  return ['--print', '--verbose', '--output-format', 'stream-json',
    ...(hasImages ? ['--input-format', 'stream-json'] : []),
    ...(sessionId ? ['--resume', sessionId] : [])];
}

export function agentText(event: Record<string, unknown>): string | undefined {
  const item = event.item as { type?: string; text?: unknown } | undefined;
  if (event.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string') {
    return item.text;
  }
  if (event.type === 'result' && typeof event.result === 'string') return event.result;
}

function compactProgress(text: string, max = 72): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > max ? `${normalized.slice(0, max - 3)}...` : normalized;
}

function stripShellPrefix(cmd: string): string {
  return cmd.replace(/^\/?(?:usr\/)?bin\/(?:ba)?sh\s+-[a-z]*c\s+(['"]?)/i, '').replace(/['"]$/, '');
}

export function agentProgress(event: Record<string, unknown>): string | undefined {
  const item = event.item as {
    type?: string;
    command?: unknown;
    exit_code?: unknown;
    tool?: unknown;
    name?: unknown;
  } | undefined;
  if (event.type === 'item.started' && item) {
    if (item.type === 'command_execution' && typeof item.command === 'string') {
      return `正在执行: ${compactProgress(stripShellPrefix(item.command))}`;
    }
    if (item.type === 'mcp_tool_call') {
      const name = typeof item.tool === 'string' ? item.tool : typeof item.name === 'string' ? item.name : 'mcp';
      return `调用工具: ${name}`;
    }
  }
  if (event.type === 'item.completed' && item) {
    if (item.type === 'file_change') return '已修改工作区文件';
    if (item.type === 'command_execution' && typeof item.exit_code === 'number' && item.exit_code !== 0) {
      const cmd = typeof item.command === 'string' ? compactProgress(stripShellPrefix(item.command), 52) : '';
      return `命令退出(${item.exit_code})${cmd ? `: ${cmd}` : ''}`;
    }
  }
  if (event.type === 'assistant') {
    const content = (event.message as { content?: unknown } | undefined)?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const tool = block as { type?: string; name?: unknown; input?: Record<string, unknown> };
        if (tool.type !== 'tool_use' || typeof tool.name !== 'string') continue;
        const input = tool.input ?? {};
        if (tool.name === 'Bash' && typeof input.command === 'string') {
          return `正在执行: ${compactProgress(input.command)}`;
        }
        if ((tool.name === 'Edit' || tool.name === 'Write' || tool.name === 'MultiEdit') && typeof input.file_path === 'string') {
          return `修改文件: ${compactProgress(input.file_path, 60)}`;
        }
        if ((tool.name === 'Read' || tool.name === 'Grep' || tool.name === 'Glob')) {
          const target = typeof input.file_path === 'string' ? input.file_path : typeof input.pattern === 'string' ? input.pattern : '';
          return target ? `查看: ${compactProgress(target, 60)}` : `调用工具: ${tool.name}`;
        }
        return `调用工具: ${tool.name}`;
      }
    }
  }
}

function parseEvent(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

async function encodeStdinPayload(request: AgentRequest): Promise<string> {
  if (request.provider !== 'claude' || !request.images?.length) return request.prompt;
  const imageBlocks = await Promise.all(request.images.map(async image => ({
    type: 'image',
    source: {
      type: 'base64',
      media_type: image.mimeType,
      data: (await readFile(image.hostPath)).toString('base64'),
    },
  })));
  return `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        ...imageBlocks,
        { type: 'text', text: request.prompt },
      ],
    },
  })}\n`;
}

export async function runAgent(request: AgentRequest,
  onEvent: (event: Record<string, unknown>) => void = () => {}): Promise<string> {
  const images = request.images ?? [];
  const hasImages = images.length > 0;
  const args = agentArgs(request.provider, request.sessionId, hasImages);
  if (request.forkSession) {
    if (!request.sessionId) throw new Error('会话分叉需要父会话 ID');
    if (request.provider === 'codex') args[1] = 'fork';
    else args.push('--fork-session');
  }
  const imageOptions = request.provider === 'codex' && hasImages ? images.flatMap(image => ['-i', image.path]) : [];
  args.splice(request.provider === 'codex' ? (request.sessionId ? 2 : 1) : 0, 0, ...(request.options ?? []), ...imageOptions);
  const stdinPayload = await encodeStdinPayload(request);
  const command = [...(request.launcher ?? []), request.executable ?? request.provider, ...args];
  const child = spawn(command[0], command.slice(1), {
      cwd: request.cwd, env: request.env, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const kill = (signal: NodeJS.Signals) => {
    try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch { /* exited */ }
  };
  const abort = () => { kill('SIGTERM'); killTimer ??= setTimeout(() => kill('SIGKILL'), 1500); };
  request.signal?.addEventListener('abort', abort, { once: true });
  if (request.signal?.aborted) abort();
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  let diagnostic = '';
  let eventError = '';
  let rawOut = '';
  let sessionId = request.forkSession ? undefined : request.sessionId;
  let failed = false;
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    diagnostic = (diagnostic + text).slice(-4096);
  });
  child.stdin.on('error', () => {});
  child.stdin.end(stdinPayload);
  const read = async () => {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    for await (const line of lines) {
      const event = parseEvent(line);
      if (!event) {
        if (line.trim()) rawOut = `${rawOut}\n${line.trim()}`.slice(-1024);
        continue;
      }
      if (request.provider === 'codex' && event.type === 'thread.started' && typeof event.thread_id === 'string') {
        if (!request.forkSession || event.thread_id !== request.sessionId) {
          sessionId = event.thread_id; request.onSessionId?.(sessionId);
        }
      }
      if (request.provider === 'codex' && event.type === 'thread.started' && typeof event.model === 'string') request.onModel?.(event.model);
      if (request.provider === 'claude' && event.type === 'system' && event.subtype === 'init' && typeof event.model === 'string') request.onModel?.(event.model);
      if (request.provider === 'claude' && typeof event.session_id === 'string') {
        if (!request.forkSession || event.session_id !== request.sessionId) {
          sessionId = event.session_id; request.onSessionId?.(sessionId);
        }
      }
      if (request.provider === 'codex' && (event.type === 'response.output_text.delta' || event.type === 'agent_message.delta')) {
        const delta = event.delta;
        if (typeof delta === 'string') request.onTextDelta?.(delta);
      }
      if (event.type === 'error' && typeof event.message === 'string') {
        eventError = event.message;
      } else if (event.type === 'turn.failed') {
        const err = event.error as { message?: unknown } | undefined;
        if (typeof err?.message === 'string') eventError = err.message;
      } else if (event.type === 'result' && event.is_error === true && typeof event.result === 'string') {
        eventError = event.result;
      }
      failed ||= event.type === 'turn.failed' || (event.type === 'result' && event.is_error === true);
      onEvent(event);
    }
  };
  try {
    const [code] = await Promise.all([exit, read()]);
    if (request.signal?.aborted) throw new Error('Agent aborted');
    if (code !== 0 || failed) {
      const detail = diagnostic.trim() || eventError.trim() || rawOut.trim();
      throw new Error(`${request.provider} 执行失败（退出码 ${code}）${detail ? `：${detail}` : ''}`);
    }
    if (!sessionId) throw new Error(`${request.provider} 未返回会话 ID`);
    return sessionId;
  } catch (error) {
    kill('SIGTERM');
    throw error;
  } finally {
    clearTimeout(killTimer);
    request.signal?.removeEventListener('abort', abort);
  }
}
