import { randomUUID } from 'node:crypto';
import type { IncomingAttachment } from '../core/attachments.js';
import type { ReplyCapability } from '../sdk/channel.js';
import type { Runtime } from '../runtime/index.js';

// 跟踪后台任务、提交计数与心跳，避免 start.ts 承担并发记账。
export class TurnTracker {
  private tasks = new Set<Promise<unknown>>();
  private pending = 0;
  private startedAt: number | undefined;
  private lastOutputAt = Date.now();

  track<T>(task: Promise<T>): Promise<T> {
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task)).catch(() => {});
    return task;
  }

  beginTurn() {
    if (this.pending === 0) this.startedAt = Date.now();
    this.pending++;
  }

  endTurn() {
    this.pending = Math.max(0, this.pending - 1);
    if (this.pending === 0) this.startedAt = undefined;
  }

  markOutput() {
    this.lastOutputAt = Date.now();
  }

  // 25 秒无输出时提示仍在处理；返回提示文案或 undefined。
  idleHint(now = Date.now()): string | undefined {
    if (this.pending === 0 || this.startedAt === undefined || now - this.lastOutputAt < 25_000) return undefined;
    const elapsed = Math.max(1, Math.round((now - this.startedAt) / 1000));
    const formatted = elapsed >= 60 ? `${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒` : `${elapsed} 秒`;
    this.lastOutputAt = now;
    return `[提示] 后台仍在处理中（已耗时 ${formatted}），请稍候...`;
  }

  busy() { return this.pending > 0 || this.tasks.size > 0; }

  async drain() {
    await Promise.allSettled([...this.tasks]);
  }
}

// 渠道入站消息与本地输入共用同一提交入口。
export type Submission = {
  chat: string;
  text: string;
  id: string;
  attachments?: IncomingAttachment[];
  channelId?: string;
  reply?: ReplyCapability;
};

export const localChatId = () => `local-${randomUUID()}`;

export function attachmentTag(index: number, kind: IncomingAttachment['kind'] = 'image', name?: string, color = false) {
  const label = kind === 'file' ? `[文件#${index}${name ? `:${name}` : ''}]` : `[图片#${index}]`;
  return color ? `\x1b[36m${label}\x1b[0m` : label;
}

export type SubmitDeps = {
  runtime: Runtime;
  tracker: TurnTracker;
  localChat: string;
  aborted: () => boolean;
  record: (text: string) => void;
  print: (text: string) => void;
  notifier: (chat: string, text: string, channelId: string) => Promise<void>;
};

// 本地输入与渠道入站共用同一个提交入口，统一跟踪并发与失败通知。
export function createSubmit(deps: SubmitDeps) {
  return (chat: string, text: string, id: string = randomUUID(), attachments?: IncomingAttachment[], channelId?: string, reply?: ReplyCapability, verifiedAudience?: import('../channels/types.js').ChannelMessage['verifiedAudience']) => {
    if ((!text.trim() && !attachments?.length) || deps.aborted()) return;
    deps.tracker.beginTurn();
    const turn = deps.runtime.receive({ id, chat, text, ...(attachments?.length ? { attachments } : {}), ...(channelId ? { channelId } : {}), ...(reply ? { reply } : {}), ...(verifiedAudience ? { verifiedAudience } : {}) })
      .catch(error => {
        const detail = error instanceof Error ? error.message.split('\n')[0] : '';
        deps.record(`主会话处理失败：${detail}`);
        deps.print(`主会话处理失败 ${detail}`);
        if (channelId && chat !== deps.localChat && !deps.aborted()) {
          void deps.notifier(chat, `主会话处理失败：${detail || '未知错误'}`, channelId).catch(() => {});
        }
      })
      .finally(() => deps.tracker.endTurn());
    deps.tracker.track(turn);
  };
}
