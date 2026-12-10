import type { ChannelConnection } from '../channels/index.js';
import { taskNoticeSummary } from '../core/outbox.js';
import type { ChannelListener } from './channel-listener.js';
import type { TurnTracker } from './lifecycle.js';
import type { IncomingAttachment } from '../core/attachments.js';
import { readPastedImage } from '../input/router.js';

export type WiringDeps = {
  localChat: string;
  channelId?: string;
  channelLabel: string;
  supportsImages: boolean;
  channel: () => ChannelConnection | undefined;
  online: () => boolean;
  listener: ChannelListener | undefined;
  record: (text: string) => void;
  aborted: () => boolean;
};

// Runtime 的渠道投递回调：send 负责普通通知，taskNotice 负责 outbox 入队。
export function createChannelWiring(deps: WiringDeps) {
  const send = async (chat: string, text: string, options?: { channelId?: string; images?: string[]; suppressDisplay?: boolean }) => {
    if (chat === deps.localChat || !options?.channelId || options.channelId !== deps.channelId) return;
    const current = deps.channel();
    if (!current || !deps.online()) throw new Error(`${deps.channelLabel}连接未就绪`);
    if (!deps.supportsImages && options?.images?.length) {
      deps.record(`${deps.channelLabel}不支持图片，已降级为仅发送文本`);
      await current.notify(chat, text);
    } else {
      await current.notify(chat, text, options?.images ? { images: options.images } : undefined);
    }
  };
  const notice = async (chat: string, text: string, options?: { channelId?: string }) => {
    if (chat === deps.localChat || !options?.channelId || options.channelId !== deps.channelId) return;
    if (!deps.listener) throw new Error(`${deps.channelLabel}任务通知未配置`);
    await deps.listener.outbox.push({ chat, text: taskNoticeSummary(text) });
    deps.listener.flushNotices();
  };
  return { send, notice };
}

export type PasteDeps = {
  tracker: TurnTracker;
  staged: IncomingAttachment[];
  print: (text: string) => void;
  printTag: () => void;
  aborted: () => boolean;
};

// 剪贴板图片快捷键：失败只提示，不进入暂存附件。
export function createPasteHandler(deps: PasteDeps) {
  let pasting = false;
  return async () => {
    if (deps.aborted() || pasting) return;
    pasting = true;
    const task = readPastedImage().then(result => {
      if (deps.aborted()) return;
      if (result.kind === 'error') { deps.print(result.message); return; }
      deps.staged.push(result.attachment);
      if (!deps.aborted()) deps.printTag();
    }).finally(() => { pasting = false; });
    deps.tracker.track(task);
  };
}
