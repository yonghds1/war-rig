import { clearLine, cursorTo } from 'node:readline';
import type { HostEvent } from '../host/events.js';
import type { UiAdapter } from './types.js';

export type ConsoleUiOptions = {
  terminal: boolean;
  sanitize: (text: string) => string;
  isAborted?: () => boolean;
  localChat: string;
  channelLabel?: string;
  onOutput?: () => void;
};

// 输出格式与重构前 start.ts 完全一致；现有测试以此作为回归标准。
export class ConsoleUi implements UiAdapter {
  private streamActive = false;
  private streamId = '';
  private streamText = '';
  private prompt?: () => void;

  constructor(private options: ConsoleUiOptions) {}

  setPrompt(prompt: () => void) {
    this.prompt = prompt;
  }

  private notifyOutput() {
    this.options.onOutput?.();
  }

  finishStream() {
    if (!this.streamActive) return;
    this.streamActive = false;
    process.stdout.write('\n');
    if (!this.options.isAborted?.()) this.prompt?.();
  }

  private printLine(raw: string) {
    this.finishStream();
    if (this.options.terminal && !this.options.isAborted?.()) {
      clearLine(process.stdout, 0);
      cursorTo(process.stdout, 0);
    }
    console.log(raw);
    if (this.options.terminal && !this.options.isAborted?.()) this.prompt?.();
  }

  print(text: string, prefix = '') {
    this.notifyOutput();
    this.printLine(prefix + this.options.sanitize(text));
  }

  private replyLabel(session: { chat: string; channelId?: string; workspace: string }) {
    if (session.chat === this.options.localChat) return '';
    return session.channelId ? `[${session.channelId} · ${session.workspace}] ` : `[${session.workspace}] `;
  }

  render(event: HostEvent) {
    switch (event.kind) {
      case 'reply': {
        if (!this.options.terminal || this.options.isAborted?.()) return false;
        const label = this.replyLabel(event.session);
        if (event.type === 'delta') {
          if (!this.streamActive || this.streamId !== event.session.sessionId) {
            this.finishStream();
            if (label) process.stdout.write(this.options.sanitize(label));
            this.streamId = event.session.sessionId;
            this.streamText = '';
            this.streamActive = true;
          }
          const delta = this.options.sanitize(event.delta ?? '');
          process.stdout.write(delta);
          this.streamText += delta;
          this.notifyOutput();
          return;
        }
        if (event.type === 'abort') {
          if (this.streamId === event.session.sessionId) this.finishStream();
          return;
        }
        const finalText = this.options.sanitize(event.text);
        if (!this.streamActive || this.streamId !== event.session.sessionId || !finalText.startsWith(this.streamText)) {
          this.finishStream();
          if (label) process.stdout.write(this.options.sanitize(label));
          process.stdout.write(finalText + '\n');
          this.notifyOutput();
          if (!this.options.isAborted?.()) this.prompt?.();
          return true;
        }
        const suffix = finalText.slice(this.streamText.length);
        if (suffix) process.stdout.write(suffix);
        this.finishStream();
        this.notifyOutput();
        return true;
      }
      case 'agent.message':
        if (event.suppressDisplay) return;
        this.print(`Furiosa > ${event.text}`, event.chat === this.options.localChat ? '' : `[${event.channelId ?? this.options.channelLabel ?? ''}] `);
        return;
      case 'operation.state':
        if (event.status !== 'running') this.print(`[应用 · ${event.workspace}] ${event.text}`);
        return;
      case 'progress':
        this.print(event.text, '[沙盒] ');
        return;
      case 'task.notice':
        this.print(event.text, event.chat === this.options.localChat ? '' : `[${event.channelId ?? this.options.channelLabel}] `);
        return;
      case 'channel.notice':
        this.print(event.detail, `[${event.channelId}] `);
        return;
      case 'channel.state':
        if (event.state === 'ready') this.print('已连接', `[${event.channelId}] `);
        else if (event.state === 'error') this.print(event.detail ?? '连接失败', `[${event.channelId}] `);
        return;
      case 'log':
        return;
    }
  }
}
