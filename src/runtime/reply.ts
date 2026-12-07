import type { ReplyCapability, ReplySession } from '../sdk/channel.js';
import type { ReplyContext, ReplyObserver } from './types.js';

export class TurnReply {
  private session?: ReplySession;
  private unavailable = false;
  private ended = false;
  private revision = 0;
  private text = '';
  finalText = '';
  // 展示端是否已完整呈现最终文本；仅在退回普通发送时用于避免重复打印。
  displayed = false;

  constructor(
    private capability: ReplyCapability | undefined,
    private observer: ReplyObserver | undefined,
    private context: ReplyContext,
    private prefix = '',
  ) {}

  private async cleanupSession(reason?: unknown) {
    try { await this.session?.abort(reason); }
    catch { /* 插件清理失败不能阻断普通消息降级。 */ }
  }

  private getSession() {
    if (!this.capability || this.unavailable) return undefined;
    try { return this.session ??= this.capability.createSession(); }
    catch { this.unavailable = true; return undefined; }
  }

  private display(type: 'delta' | 'complete' | 'abort', delta?: string) {
    try {
      return this.observer?.({ ...this.context, type, text: this.text, revision: this.revision, ...(delta !== undefined ? { delta } : {}) }) === true;
    } catch { return false; }
  }

  delta(delta: string) {
    if (this.ended || !delta) return;
    this.text += delta;
    this.revision++;
    this.display('delta', delta);
    try {
      this.getSession()?.publish({ type: 'text_delta', delta: this.revision === 1 ? this.prefix + delta : delta, text: this.prefix + this.text, revision: this.revision });
    } catch {
      this.unavailable = true;
    }
  }

  async complete(finalText: string): Promise<boolean> {
    if (this.ended) return false;
    this.ended = true;
    this.text = finalText;
    this.finalText = this.prefix + finalText;
    this.revision++;
    this.displayed = this.display('complete') === true;
    if (!finalText) {
      await this.cleanupSession();
      return true;
    }
    const session = this.getSession();
    if (session) {
      try {
        await session.complete({ text: this.prefix + finalText, revision: this.revision });
        return true;
      } catch {
        this.unavailable = true;
      }
    }
    await this.cleanupSession();
    // 无渠道会话时，展示端已完整呈现最终文本就无需再普通发送。
    return !this.capability && this.displayed;
  }

  async abort(reason?: unknown) {
    if (this.ended) return;
    this.ended = true;
    this.revision++;
    this.display('abort');
    await this.cleanupSession(reason);
  }
}
