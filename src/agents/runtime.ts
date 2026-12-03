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
  signal?: AbortSignal;
  options?: string[];
  launcher?: string[];
  env?: NodeJS.ProcessEnv;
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
  const imageOptions = request.provider === 'codex' && hasImages ? images.flatMap(image => ['-i', image.path]) : [];
  args.splice(request.provider === 'codex' ? (request.sessionId ? 2 : 1) : 0, 0, ...(request.options ?? []), ...imageOptions);
  const stdinPayload = await encodeStdinPayload(request);
  const command = [...(request.launcher ?? []), request.executable ?? request.provider, ...args];
  const child = spawn(command[0], command.slice(1), {
      cwd: request.cwd, env: request.env, signal: request.signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  let diagnostic = '';
  let sessionId = request.sessionId;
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
      if (!event) continue;
      if (request.provider === 'codex' && event.type === 'thread.started' && typeof event.thread_id === 'string') {
        sessionId = event.thread_id;
      }
      if (request.provider === 'claude' && typeof event.session_id === 'string') {
        sessionId = event.session_id;
      }
      failed ||= event.type === 'turn.failed' || (event.type === 'result' && event.is_error === true);
      onEvent(event);
    }
  };
  try {
    const [code] = await Promise.all([exit, read()]);
    if (code !== 0 || failed) {
      throw new Error(`${request.provider} 执行失败（退出码 ${code}）${diagnostic.trim() ? `：${diagnostic.trim()}` : ''}`);
    }
    if (!sessionId) throw new Error(`${request.provider} 未返回会话 ID`);
    return sessionId;
  } catch (error) {
    child.kill();
    throw error;
  }
}
