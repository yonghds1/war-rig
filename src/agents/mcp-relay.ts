import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';
import type { McpServerConfig } from '../core/config.js';
import { anySignal } from '../core/signal.js';

export const mcpRelayKey = 'RIG_INTERNAL_MCP_TOKEN';
const MAX_BODY = 4 * 1024 * 1024;
const RPC_TIMEOUT_MS = 60_000;

interface StdioPeer {
  send: (payload: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
  close: () => void;
}

type StdioServerConfig = Extract<McpServerConfig, { command: string }>;

const STDIO_BASE_ENV = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL',
  'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE',
];

export function buildStdioEnv(config: StdioServerConfig, hostEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of new Set([...STDIO_BASE_ENV, ...(config.allowedHostEnv ?? [])])) {
    if (Object.hasOwn(hostEnv, key) && hostEnv[key] !== undefined) env[key] = hostEnv[key];
  }
  return { ...env, ...config.env };
}

function createStdioPeer(config: StdioServerConfig): StdioPeer {
  let child: ChildProcessWithoutNullStreams | undefined;
  let nextId = 1;
  const pending = new Map<number, {
    originalId: unknown;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();

  const failAll = (reason: string) => {
    for (const entry of pending.values()) entry.reject(new Error(reason));
    pending.clear();
    child = undefined;
  };

  const ensureChild = () => {
    if (child) return child;
    const proc = spawn(config.command, config.args ?? [], {
      env: buildStdioEnv(config),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = proc;
    const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          entry.resolve({ ...msg, id: entry.originalId });
        }
      } catch { /* ignore non-JSON lines on stdout */ }
    });
    proc.stderr.on('data', () => {});
    proc.once('error', error => {
      lines.close();
      failAll(`外部 MCP 启动失败：${error.message}`);
    });
    proc.once('close', code => {
      lines.close();
      failAll(`外部 MCP 进程已退出（${code ?? 'signal'}）`);
    });
    return proc;
  };

  return {
    send: (payload, signal) => {
      const proc = ensureChild();
      if (!Object.hasOwn(payload, 'id') || payload.id === undefined) {
        proc.stdin.write(`${JSON.stringify(payload)}\n`);
        return Promise.resolve(undefined);
      }
      const rpcId = nextId++;
      const originalId = payload.id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(rpcId);
          reject(new Error('外部 MCP 请求超时'));
        }, RPC_TIMEOUT_MS);
        const onAbort = () => {
          clearTimeout(timer);
          pending.delete(rpcId);
          reject(new Error('外部 MCP 请求已取消'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        pending.set(rpcId, {
          originalId,
          resolve: value => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            resolve(value);
          },
          reject: error => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            reject(error);
          },
        });
        proc.stdin.write(`${JSON.stringify({ ...payload, id: rpcId })}\n`, err => {
          if (err && pending.has(rpcId)) {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            pending.delete(rpcId);
            reject(err);
          }
        });
      });
    },
    close: () => {
      const proc = child;
      failAll('MCP 网关已关闭');
      proc?.stdin.end();
      proc?.kill();
    },
  };
}

function isLoopback(url: URL) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

export async function startMcpRelay(servers: Record<string, McpServerConfig>) {
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${token}`);
  const dispatcher = new EnvHttpProxyAgent();
  const lifecycle = new AbortController();
  const stdioPeers = new Map<string, StdioPeer>();

  const server = createServer((req, res) => {
    void (async () => {
      const auth = Buffer.from(req.headers.authorization ?? '');
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
        res.writeHead(401).end();
        return;
      }
      const match = /^\/mcp\/([a-zA-Z][a-zA-Z0-9_-]{0,40})$/.exec(req.url ?? '');
      const name = match?.[1];
      if (req.method !== 'POST' || !name || !Object.hasOwn(servers, name)) {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > MAX_BODY) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const disconnect = new AbortController();
      res.once('close', () => disconnect.abort());
      const signal = anySignal([lifecycle.signal, disconnect.signal]);

      const target = servers[name];
      if ('url' in target) {
        const endpoint = new URL(target.url);
        const upstream = await undiciFetch(endpoint, {
          method: 'POST',
          redirect: 'manual',
          dispatcher: isLoopback(endpoint) ? undefined : dispatcher,
          signal,
          body,
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(target.headers ?? {}),
          },
        });
        res.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') ?? 'application/json',
        });
        if (upstream.body) await pipeline(upstream.body, res, { signal });
        else res.end();
        return;
      }

      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      } catch {
        res.writeHead(400).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }));
        return;
      }
      let peer = stdioPeers.get(name);
      if (!peer) {
        peer = createStdioPeer(target);
        stdioPeers.set(name, peer);
      }
      const reply = await peer.send(payload, signal);
      if (reply === undefined) {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    })().catch(error => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: error instanceof Error ? error.message : 'MCP gateway error' },
      }));
    });
  });

  server.requestTimeout = 65_000;
  const close = async () => {
    lifecycle.abort();
    for (const peer of stdioPeers.values()) peer.close();
    stdioPeers.clear();
    const stopped = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await Promise.all([stopped, dispatcher.destroy()]);
  };

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('无法绑定 MCP 转发端口');
    return {
      baseUrl: `http://host.docker.internal:${addr.port}/mcp`,
      localBaseUrl: `http://127.0.0.1:${addr.port}/mcp`,
      token,
      servers: Object.keys(servers),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
