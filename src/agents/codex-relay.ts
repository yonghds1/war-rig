import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parse } from 'smol-toml';
import { EnvHttpProxyAgent, fetch } from 'undici';
import { anySignal } from '../core/signal.js';

export class AgentConfigError extends Error {}
const maxBody = 32 * 1024 * 1024;
export const relayKey = 'RIG_INTERNAL_CODEX_RELAY_TOKEN';
export type HostCodex = { model: string; url: URL; key: string; id: string };

export async function hostCodex(): Promise<HostCodex> {
  try {
    const path = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
    const cfg = parse(await readFile(path, 'utf8'));
    if (typeof cfg.model_provider !== 'string' || typeof cfg.model !== 'string' || !cfg.model.trim()) throw new Error();
    const providers = cfg.model_providers as Record<string, Record<string, unknown>> | undefined;
    const provider = providers && Object.hasOwn(providers, cfg.model_provider) ? providers[cfg.model_provider] : undefined;
    if (!provider || typeof provider.base_url !== 'string' || (provider.wire_api !== undefined && provider.wire_api !== 'responses') || provider.requires_openai_auth || provider.http_headers || provider.env_http_headers || provider.auth) throw new Error();
    const key = typeof provider.env_key === 'string' ? process.env[provider.env_key] : provider.experimental_bearer_token;
    if (typeof key !== 'string' || !/^[\x21-\x7e]+$/.test(key)) throw new AgentConfigError('宿主 Codex 缺少可用的 Bearer 凭证');
    const url = new URL(provider.base_url);
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url)))) throw new Error();
    url.pathname = url.pathname.replace(/\/+$/, '') + '/responses';
    const id = createHash('sha256').update(JSON.stringify([path, cfg.model_provider, url.href])).digest('hex');
    return { model: cfg.model, url, key, id };
  } catch (error) {
    if (error instanceof AgentConfigError) throw error;
    throw new AgentConfigError('无法复用宿主 Codex：需要显式的自定义 Responses provider、模型和 HTTPS 或宿主回环网关；也可使用工作区手动配置');
  }
}

function loopback(url: URL) { return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname); }

async function gatewayDiagnostic(response: Awaited<ReturnType<typeof fetch>>, secrets: string[]) {
  const reader = response.body?.getReader();
  if (!reader) return 'Host model gateway rejected the request';
  const timer = setTimeout(() => { void reader.cancel().catch(() => {}); }, 2000);
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 8192) return 'Host model gateway rejected the request (diagnostic too large)';
      chunks.push(Buffer.from(value));
    }
    const error = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.error;
    if (!error || typeof error.message !== 'string') return 'Host model gateway rejected the request';
    let message = error.message;
    for (const secret of secrets) message = message.split(secret).join('[REDACTED]');
    return message.replace(/Bearer\s+\S+|\bsk-[A-Za-z0-9_.-]+/gi, '[REDACTED]')
      .replace(/(?:api[_-]?key|token|password|secret)\s*[=:]\s*[^\s,;"}]+/gi, '[REDACTED]')
      .replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 1000);
  } catch {
    return 'Host model gateway rejected the request';
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
}

export async function startCodexRelay(profile: HostCodex) {
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${token}`);
  const dispatcher = loopback(profile.url) ? undefined : new EnvHttpProxyAgent();
  const lifecycle = new AbortController();
  const server = createServer((req, res) => {
    void (async () => {
      const auth = Buffer.from(req.headers.authorization ?? '');
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) { res.writeHead(401).end(); return; }
      if (req.method !== 'POST' || req.url !== '/v1/responses') { res.writeHead(404).end(); return; }
      if (req.headers['content-encoding'] || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) { res.writeHead(415).end(); return; }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > maxBody) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      let model: unknown;
      try { model = JSON.parse(body.toString('utf8'))?.model; } catch { res.writeHead(400).end(); return; }
      if (model !== profile.model) { res.writeHead(400).end('Model does not match the authorized host profile'); return; }
      const disconnect = new AbortController();
      res.once('close', () => disconnect.abort());
      const signal = anySignal([lifecycle.signal, disconnect.signal]);
      const upstream = await fetch(profile.url, {
        method: 'POST', redirect: 'manual', dispatcher, signal, body,
        headers: { authorization: `Bearer ${profile.key}`, 'content-type': 'application/json', accept: 'text/event-stream, application/json' },
      });
      if (!upstream.ok) {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        for (const name of ['retry-after', 'x-request-id', 'openai-request-id', 'x-cpa-trace-id']) {
          const value = upstream.headers.get(name);
          if (value && value.length <= 256 && /^[\x20-\x7e]+$/.test(value) && !value.includes(profile.key) && !value.includes(token)) headers[name] = value;
        }
        const message = await gatewayDiagnostic(upstream, [profile.key, token]);
        res.writeHead(upstream.status >= 300 && upstream.status < 400 ? 502 : upstream.status, headers)
          .end(JSON.stringify({ error: { message, type: 'gateway_error' } }));
        return;
      }
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
      if (upstream.body) await pipeline(upstream.body, res, { signal });
      else res.end();
    })().catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end('Host model gateway unavailable');
    });
  });
  server.requestTimeout = 60000;
  const close = async () => {
    lifecycle.abort();
    const stopped = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await Promise.all([stopped, dispatcher?.destroy()]);
  };
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error();
    return { url: `http://host.docker.internal:${addr.port}/v1`, token, close };
  } catch {
    await close();
    throw new AgentConfigError('无法启动宿主 Codex 转发服务');
  }
}
