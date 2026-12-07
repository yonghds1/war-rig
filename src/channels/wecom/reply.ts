import { randomUUID } from 'node:crypto';
import type { ReplyCapability, ReplyEvent, ReplySession, ReplySnapshot } from '../../sdk/channel.js';

// 从回调接收起保守使用五分钟窗口，并给每分钟 30 次流更新留出余量。
const REPLY_WINDOW_MS = 5 * 60_000;
const SEND_INTERVAL_MS = 2_100;
const MAX_CONTENT_BYTES = 20_480;

type SendStream = (reqId: string, streamId: string, snapshot: ReplySnapshot, finish: boolean) => Promise<void>;
type Deferred = { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void };

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  // 后台投递可能先于 complete() 失败；保留拒绝结果，同时避免未处理的拒绝。
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

function asError(reason: unknown, fallback: string): Error {
  return reason instanceof Error ? reason : new Error(reason === undefined ? fallback : String(reason));
}

/** 单连接的回复能力及共享串行流式发送通道。 */
export class WeComReplies {
  private capabilities = new Map<string, { expiresAt: number; capability: ReplyCapability }>();
  private sessions = new Set<StreamSession>();
  private queued = new Set<StreamSession>();
  private timer?: ReturnType<typeof setTimeout>;
  private busy = false;
  private nextSendAt = 0;
  private closed?: Error;

  constructor(private send: SendStream) {}

  /** 仅为已接收的入站回调创建能力，主动通知不能调用。 */
  capture(reqId: string): ReplyCapability {
    if (!reqId || this.closed) throw this.closed ?? new Error('企微流式回复缺少入站 req_id');
    const now = Date.now();
    for (const [id, entry] of this.capabilities) {
      if (entry.expiresAt <= now) this.capabilities.delete(id);
    }
    const existing = this.capabilities.get(reqId);
    if (existing) return existing.capability;
    const expiresAt = now + REPLY_WINDOW_MS;
    let created = false;
    const capability: ReplyCapability = {
      createSession: () => {
        if (this.closed) throw this.closed;
        if (Date.now() >= expiresAt) throw new Error('企微流式回复已过有效期');
        if (created) throw new Error('企微同一条入站消息只能创建一个回复会话');
        created = true;
        const session = new StreamSession(this, reqId, expiresAt);
        this.sessions.add(session);
        return session;
      },
    };
    this.capabilities.set(reqId, { expiresAt, capability });
    return capability;
  }

  reply(reqId: string): ReplyCapability {
    if (this.closed) throw this.closed;
    const entry = this.capabilities.get(reqId);
    if (!entry || Date.now() >= entry.expiresAt) throw new Error('企微流式回复缺少有效的入站 req_id');
    return entry.capability;
  }

  enqueue(session: StreamSession) {
    if (this.closed) { session.fail(this.closed); return; }
    this.sessions.add(session);
    this.queued.add(session);
    this.pump();
  }

  release(session: StreamSession) {
    this.queued.delete(session);
    this.sessions.delete(session);
    if (!this.queued.size) { clearTimeout(this.timer); this.timer = undefined; }
  }

  close(reason: Error) {
    if (this.closed) return;
    this.closed = reason;
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const session of this.sessions) session.fail(reason);
    this.queued.clear();
    this.capabilities.clear();
  }

  private pump() {
    if (this.closed || this.busy || this.timer || !this.queued.size) return;
    const wait = this.nextSendAt - Date.now();
    if (wait > 0) {
      this.timer = setTimeout(() => { this.timer = undefined; this.pump(); }, wait);
      this.timer.unref?.();
      return;
    }
    const session = this.queued.values().next().value!;
    this.queued.delete(session);
    const update = session.take();
    if (!update) { this.pump(); return; }
    this.busy = true;
    this.nextSendAt = Date.now() + SEND_INTERVAL_MS;
    // 取得发送通道后才获取快照，慢 ACK 后面不积压旧快照。
    void Promise.resolve().then(() => this.send(session.reqId, session.streamId, update.snapshot, update.finish)).then(
      () => session.ack(update.finish),
      error => session.sendFailed(error, update.finish),
    ).finally(() => { this.busy = false; this.pump(); });
  }
}

class StreamSession implements ReplySession {
  readonly streamId = randomUUID();
  private phase: 'open' | 'completing' | 'aborting' | 'closed' = 'open';
  private accepted?: ReplySnapshot;
  private latest?: ReplySnapshot;
  private sent?: ReplySnapshot;
  private finished = false;
  private failure?: Error;
  private completion?: Deferred;
  private abortion?: Deferred;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private lane: WeComReplies, readonly reqId: string, private expiresAt: number) {
    this.armExpiry();
  }

  private armExpiry() {
    this.timer = setTimeout(() => this.fail(new Error('企微流式回复已过有效期')), Math.max(0, this.expiresAt - Date.now()));
    this.timer.unref?.();
  }

  private accept(snapshot: ReplySnapshot) {
    if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) throw new Error('企微流式回复 revision 无效');
    // revision 包括在途和已确认的更新；相同版本是不可变的重复消息。
    if (this.accepted && snapshot.revision <= this.accepted.revision) return;
    if (Buffer.byteLength(snapshot.text, 'utf8') > MAX_CONTENT_BYTES) throw new Error('企微流式回复超过 20480 字节限制');
    this.accepted = { text: snapshot.text, revision: snapshot.revision };
    this.latest = this.accepted;
  }

  publish(event: ReplyEvent) {
    if (this.failure) throw this.failure;
    if (this.phase !== 'open') return;
    try {
      this.checkExpiry();
      // 两类事件都携带完整正文，不在插件中重复追加 delta。
      this.accept(event);
      if (this.latest) this.lane.enqueue(this);
    } catch (error) { this.fail(asError(error, '企微流式回复失败')); throw error; }
  }

  complete(snapshot: ReplySnapshot): Promise<void> {
    if (this.completion) return this.completion.promise;
    this.completion = deferred();
    if (this.failure || this.phase !== 'open') {
      this.completion.reject(this.failure ?? new Error('企微流式回复已关闭'));
      return this.completion.promise;
    }
    try {
      this.checkExpiry();
      this.accept(snapshot);
      this.latest = this.accepted;
      this.phase = 'completing';
      this.lane.enqueue(this);
    } catch (error) { this.fail(asError(error, '企微流式回复失败')); }
    return this.completion.promise;
  }

  abort(reason?: unknown): Promise<void> {
    if (this.abortion) return this.abortion.promise;
    this.abortion = deferred();
    if (this.finished) { this.abortion.resolve(); return this.abortion.promise; }
    this.failure ??= asError(reason, '企微流式回复已中止');
    this.completion?.reject(this.failure);
    this.latest = undefined;
    this.cleanup();
    if (!this.sent) {
      this.phase = 'closed';
      this.abortion.resolve();
    } else {
      // 只尝试结束已投递过的正文；传输层拒绝复用超时的 req_id。
      this.phase = 'aborting';
      this.armExpiry();
      this.lane.enqueue(this);
    }
    return this.abortion.promise;
  }

  private checkExpiry() {
    if (Date.now() >= this.expiresAt) throw new Error('企微流式回复已过有效期');
  }

  take(): { snapshot: ReplySnapshot; finish: boolean } | undefined {
    if (this.phase === 'closed') return;
    try { this.checkExpiry(); } catch (error) { this.fail(asError(error, '企微流式回复已过有效期')); return; }
    const snapshot = this.phase === 'aborting' ? this.sent : this.latest;
    if (!snapshot) return;
    this.latest = undefined;
    this.sent = snapshot;
    return { snapshot, finish: this.phase !== 'open' };
  }

  ack(finish: boolean) {
    if (finish) {
      this.finished = true;
      if (this.phase === 'completing') this.completion?.resolve();
      if (this.phase === 'aborting') this.abortion?.resolve();
      this.phase = 'closed';
      this.cleanup();
    } else if (this.phase !== 'closed' && (this.latest || this.phase === 'aborting')) {
      this.lane.enqueue(this);
    }
  }

  sendFailed(reason: unknown, finish: boolean) {
    if (this.phase === 'aborting' && !finish) {
      // 中断与中间请求并发时，等待请求结束后尝试一次收尾，仍遵守失效校验。
      this.lane.enqueue(this);
    } else {
      this.fail(asError(reason, '企微流式回复发送失败'));
    }
  }

  fail(error: Error) {
    this.failure ??= error;
    this.phase = 'closed';
    this.latest = undefined;
    this.completion?.reject(this.failure);
    this.abortion?.reject(error);
    this.cleanup();
  }

  private cleanup() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.lane.release(this);
  }
}
