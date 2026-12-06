import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import WebSocket from 'ws';

async function existsExecutable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findInPath(names: string[]): Promise<string | undefined> {
  const dirs = (process.env.PATH ?? '').split(':').filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const full = join(dir, name);
      if (await existsExecutable(full)) return full;
    }
  }
}

export async function resolveBrowserBin(): Promise<string> {
  if (process.env.RIG_BROWSER_BIN) return process.env.RIG_BROWSER_BIN;
  const fromPath = await findInPath(['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge']);
  if (fromPath) return fromPath;
  for (const candidate of [
    '/usr/sbin/chromium',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
    '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe',
    '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ]) {
    if (await existsExecutable(candidate)) return candidate;
  }
  throw new Error('未找到可用浏览器（google-chrome / chromium / msedge）；请安装或设置 RIG_BROWSER_BIN');
}

export function resolveTargetUrl(raw?: unknown): string {
  const input = typeof raw === 'string' && raw.trim() ? raw.trim() : process.env.RIG_PREVIEW_URL;
  if (!input) throw new Error('请提供 url 或通过工作区预览配置 RIG_PREVIEW_URL');
  const parsed = new URL(input);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('仅支持 http:// 或 https:// 预览地址');
  }
  return parsed.href;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

async function waitForWsEndpoint(proc: ReturnType<typeof spawn>, timeoutMs: number): Promise<string> {
  return await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`浏览器启动超时：${stderr.slice(-300)}`)), timeoutMs);
    const onData = (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (match) {
        clearTimeout(timer);
        proc.stderr?.off('data', onData);
        resolve(match[1]);
      }
    };
    proc.stderr?.on('data', onData);
    proc.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`浏览器意外退出（${code ?? 'signal'}）：${stderr.slice(-300)}`));
    });
  });
}

class CdpClient {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private listeners: ((method: string, params: Record<string, unknown>) => void)[] = [];

  constructor(private ws: WebSocket) {
    ws.on('message', raw => {
      try {
        const msg = JSON.parse(raw.toString()) as CdpMessage;
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
          else entry.resolve(msg.result ?? {});
        } else if (msg.method) {
          for (const fn of this.listeners) fn(msg.method, msg.params ?? {});
        }
      } catch { /* ignore */ }
    });
  }

  onEvent(fn: (method: string, params: Record<string, unknown>) => void) {
    this.listeners.push(fn);
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

export interface InspectOptions {
  url?: unknown;
  waitMs?: unknown;
  selector?: unknown;
  captureScreenshot?: boolean;
  fullPage?: boolean;
  filename?: unknown;
  width?: unknown;
  height?: unknown;
}

export async function inspectPage(options: InspectOptions) {
  const url = resolveTargetUrl(options.url);
  const waitMs = Math.min(15_000, Math.max(0, Number(options.waitMs ?? 1500) || 1500));
  const width = Math.min(3840, Math.max(320, Number(options.width ?? 1280) || 1280));
  const height = Math.min(2160, Math.max(320, Number(options.height ?? 800) || 800));
  const selector = typeof options.selector === 'string' && options.selector.trim() ? options.selector.trim() : undefined;
  const browserBin = await resolveBrowserBin();
  const profileDir = await mkdtemp(join(tmpdir(), 'rig-browser-profile-'));

  const proc = spawn(browserBin, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    `--window-size=${width},${height}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let ws: WebSocket | undefined;
  try {
    const browserWsUrl = await waitForWsEndpoint(proc, 15_000);
    const httpBase = browserWsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
    const targetsRes = await fetch(`${httpBase}/json/list`);
    const targets = await targetsRes.json() as { type?: string; webSocketDebuggerUrl?: string }[];
    const pageTarget = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error('未能获取浏览器页面调试通道');

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws!.once('open', () => resolve());
      ws!.once('error', err => reject(err));
    });

    const cdp = new CdpClient(ws);
    const consoleErrors: string[] = [];
    const networkErrors: string[] = [];
    let loaded = false;

    cdp.onEvent((method, params) => {
      if (method === 'Page.loadEventFired') loaded = true;
      else if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
        const args = Array.isArray(params.args) ? params.args : [];
        const text = args.map((a: { value?: unknown; description?: string }) => String(a.value ?? a.description ?? '')).join(' ').trim();
        if (text) consoleErrors.push(text.slice(0, 400));
      } else if (method === 'Runtime.exceptionThrown') {
        const detail = (params.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined);
        const msg = detail?.exception?.description || detail?.text || 'Uncaught exception';
        consoleErrors.push(msg.slice(0, 400));
      } else if (method === 'Log.entryAdded') {
        const entry = params.entry as { level?: string; text?: string } | undefined;
        if (entry?.level === 'error' && entry.text) consoleErrors.push(entry.text.slice(0, 400));
      } else if (method === 'Network.responseReceived') {
        const response = params.response as { status?: number; url?: string } | undefined;
        if (response?.status && response.status >= 400) {
          networkErrors.push(`HTTP ${response.status} ${response.url ?? ''}`);
        }
      } else if (method === 'Network.loadingFailed') {
        const errText = String(params.errorText ?? 'failed');
        if (errText !== 'net::ERR_ABORTED') networkErrors.push(`NET ${errText}`);
      }
    });

    await Promise.all([
      cdp.send('Page.enable'),
      cdp.send('Runtime.enable'),
      cdp.send('Log.enable'),
      cdp.send('Network.enable'),
      cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }),
    ]);

    await cdp.send('Page.navigate', { url });
    const navDeadline = Date.now() + 15_000;
    while (!loaded && Date.now() < navDeadline) {
      await new Promise(r => setTimeout(r, 100));
    }
    if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs));

    const expr = selector
      ? `(() => ({ title: document.title, href: location.href, text: (document.querySelector(${JSON.stringify(selector)})?.innerText ?? '').slice(0, 4000) }))()`
      : `(() => ({ title: document.title, href: location.href, text: (document.body?.innerText ?? '').slice(0, 4000) }))()`;
    const evalRes = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
    const pageInfo = ((evalRes.result as { value?: { title?: string; href?: string; text?: string } } | undefined)?.value) ?? {};

    let screenshot: { path: string; bytes: number; base64: string } | undefined;
    if (options.captureScreenshot) {
      const shotRes = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        ...(options.fullPage ? { captureBeyondViewport: true } : {}),
      }, 20_000);
      const base64 = String(shotRes.data ?? '');
      const buf = Buffer.from(base64, 'base64');
      const dir = process.env.RIG_BROWSER_SCREENSHOT_DIR || process.env.RIG_SCREENSHOT_DIR || join(tmpdir(), 'rig-browser-screenshots');
      await mkdir(dir, { recursive: true });
      const rawName = typeof options.filename === 'string' && options.filename.trim()
        ? basename(options.filename.trim())
        : `browser-${Date.now()}.png`;
      const safeName = /^[A-Za-z0-9._-]+$/.test(rawName) ? rawName : `browser-${Date.now()}.png`;
      const outPath = join(dir, safeName.endsWith('.png') ? safeName : `${safeName}.png`);
      await writeFile(outPath, buf);
      screenshot = { path: outPath, bytes: buf.length, base64 };
    }

    return {
      url: pageInfo.href || url,
      title: pageInfo.title ?? '',
      textPreview: pageInfo.text ?? '',
      consoleErrors: consoleErrors.slice(0, 20),
      networkErrors: networkErrors.slice(0, 20),
      ...(screenshot ? { screenshot } : {}),
    };
  } finally {
    ws?.close();
    proc.kill('SIGKILL');
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}
