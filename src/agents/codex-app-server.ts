import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export class AppServerUnavailableError extends Error {}

interface RpcResponse {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

export class CodexAppServerSession {
  private proc?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private threadId?: string;
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private turnListener?: (msg: RpcResponse) => void;

  constructor(
    private config: {
      cwd: string;
      model?: string;
      options: string[];
      env: NodeJS.ProcessEnv;
      clientVersion?: string;
    },
  ) {}

  get currentThreadId() {
    return this.threadId;
  }

  private failAll(reason: string) {
    for (const entry of this.pending.values()) entry.reject(new Error(reason));
    this.pending.clear();
    this.proc = undefined;
  }

  private spawnServer() {
    if (this.proc) return this.proc;
    const proc = spawn('codex', ['app-server', ...this.config.options], {
      cwd: this.config.cwd,
      env: this.config.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on('line', line => {
      if (!line.trim()) return;
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        return;
      }
      if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'app-server error'));
        else entry.resolve(msg.result ?? {});
        return;
      }
      this.turnListener?.(msg);
    });
    proc.stderr.on('data', () => {});
    proc.once('error', err => {
      rl.close();
      this.failAll(`codex app-server 启动失败：${err.message}`);
    });
    proc.once('close', code => {
      rl.close();
      this.failAll(`codex app-server 已退出（${code ?? 'signal'}）`);
    });
    return proc;
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = 10_000): Promise<Record<string, unknown>> {
    const proc = this.spawnServer();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`app-server ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async ensureReady(savedThreadId?: string): Promise<string> {
    if (this.proc && this.threadId) return this.threadId;
    try {
      await this.request('initialize', {
        clientInfo: { name: 'rig', version: this.config.clientVersion ?? '0.1.7' },
      }, 4000);
      if (savedThreadId) {
        try {
          const resumed = await this.request('thread/resume', {
            threadId: savedThreadId,
            cwd: this.config.cwd,
            approvalPolicy: 'never',
            sandbox: 'read-only',
            ...(this.config.model ? { model: this.config.model } : {}),
          }, 5000);
          const id = (resumed.thread as { id?: string } | undefined)?.id ?? savedThreadId;
          this.threadId = id;
          return id;
        } catch {
          // Fall through to fresh thread/start if resume fails.
        }
      }
      const started = await this.request('thread/start', {
        cwd: this.config.cwd,
        approvalPolicy: 'never',
        sandbox: 'read-only',
        ...(this.config.model ? { model: this.config.model } : {}),
      }, 5000);
      const id = (started.thread as { id?: string } | undefined)?.id;
      if (!id) throw new Error('missing thread id');
      this.threadId = id;
      return id;
    } catch (error) {
      this.close();
      throw new AppServerUnavailableError(error instanceof Error ? error.message : String(error));
    }
  }

  async runTurn(options: {
    prompt: string;
    images?: { hostPath: string }[];
    signal: AbortSignal;
    onActivity?: () => void;
    onTextDelta?: (text: string) => void;
  }): Promise<{ reply: string; threadId: string }> {
    const threadId = this.threadId;
    if (!threadId || !this.proc) {
      throw new AppServerUnavailableError('app-server session not initialized');
    }
    const input: Record<string, unknown>[] = [{ type: 'text', text: options.prompt }];
    for (const img of options.images ?? []) {
      input.push({ type: 'localImage', path: img.hostPath });
    }
    let reply = '';
    let activeTurnId: string | undefined;
    let settled = false;
    const earlyEvents: RpcResponse[] = [];

    return await new Promise((resolve, reject) => {
      const cleanup = () => {
        settled = true;
        this.turnListener = undefined;
        options.signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (activeTurnId && this.proc) {
          void this.request('turn/interrupt', { threadId, turnId: activeTurnId }, 2000).catch(() => {});
        }
        cleanup();
        reject(new Error('Agent aborted'));
      };
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });

      const handleEvent = (msg: RpcResponse) => {
        if (settled) return;
        const params = msg.params;
        const turn = params?.turn as { id?: string } | undefined;
        const eventTurnId = params?.turnId ?? turn?.id;
        if (params?.threadId !== undefined && params.threadId !== threadId) return;
        if (eventTurnId !== activeTurnId) return;
        options.onActivity?.();
        if (msg.method === 'item/agentMessage/delta' || msg.method === 'item/agent_message/delta') {
          const delta = msg.params?.delta;
          if (typeof delta === 'string') options.onTextDelta?.(delta);
        } else if (msg.method === 'item/completed') {
          const item = msg.params?.item as { type?: string; text?: unknown } | undefined;
          if (item?.type === 'agentMessage' && typeof item.text === 'string') {
            reply = item.text;
          }
        } else if (msg.method === 'turn/completed') {
          const turn = msg.params?.turn as { status?: string; error?: { message?: string } } | undefined;
          cleanup();
          if (turn?.status === 'failed') {
            reject(new Error(turn.error?.message || 'Codex turn failed'));
          } else {
            resolve({ reply, threadId });
          }
        }
      };

      this.turnListener = msg => {
        if (!activeTurnId) {
          earlyEvents.push(msg);
          return;
        }
        handleEvent(msg);
      };

      void this.request('turn/start', {
        threadId,
        input,
        ...(this.config.model ? { model: this.config.model } : {}),
      }, 15_000).then(res => {
        const id = (res.turn as { id?: string } | undefined)?.id;
        if (!id) throw new Error('app-server 未返回 turn id');
        if (settled) {
          void this.request('turn/interrupt', { threadId, turnId: id }, 2000).catch(() => {});
          return;
        }
        activeTurnId = id;
        for (const msg of earlyEvents.splice(0)) handleEvent(msg);
      }).catch(err => {
        if (settled) return;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  close() {
    this.turnListener = undefined;
    if (this.proc) {
      this.proc.kill('SIGTERM');
      this.proc = undefined;
    }
    this.threadId = undefined;
  }
}
