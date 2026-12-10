import type { IncomingAttachment } from '../core/attachments.js';

export const CHANNEL_API_VERSION = 2;

export interface ChannelCapabilities {
  images?: boolean;
  files?: boolean;
  richText?: boolean;
}

export interface ChannelSetupContext {
  prompt: (label: string, hidden?: boolean) => Promise<string>;
}

export interface ChannelSendOptions {
  images?: string[];
}

// text 为当前完整可见正文；delta 仅是追加优化，revision 在一个会话内单调递增。
export type ReplyEvent =
  | { type: 'text_delta'; delta: string; text: string; revision: number }
  | { type: 'text_snapshot'; text: string; revision: number };

export type ReplySnapshot = { text: string; revision: number };

export interface ReplySession {
  // 只接受本地更新，不等待网络；插件必须合并中间状态并收集异步发送错误。
  publish: (event: ReplyEvent) => void;
  // 最终快照可以修订之前的内容；Promise 在投递确认后完成，失败必须 reject。
  complete: (snapshot: ReplySnapshot) => Promise<void>;
  // 尽力终结远端流并清理本地资源，不表示任务成功。
  abort: (reason?: unknown) => Promise<void>;
}

export interface ReplyCapability {
  createSession: () => ReplySession;
}

export interface ChannelMessage {
  id: string;
  chat: string;
  text: string;
  attachments?: IncomingAttachment[];
  sender?: string;
  /** Set by the authenticated channel adapter, never inferred from message text. */
  verifiedAudience?: { sender: string; kind: 'private' | 'group' };
  channelId?: string;
  // 绑定本条入站消息和当前连接的临时能力，不得序列化、持久化或传给 Agent。
  reply?: ReplyCapability;
}

export interface ChannelConnection {
  notify: (chat: string, text: string, options?: ChannelSendOptions) => Promise<void>;
  close: () => void;
}

export interface ChannelHandlers {
  onMessage: (message: ChannelMessage) => void;
  onReady?: () => void;
  onImageError?: (message: ChannelMessage, error: unknown) => void;
}

export interface ChannelDoctorResult {
  ok: boolean;
  message: string;
}

export interface ChannelPlugin<TConfig = Record<string, unknown>> {
  apiVersion: number;
  id: string;
  label: string;
  description?: string;
  capabilities?: ChannelCapabilities;
  isConfigured(channelConfig: TConfig | undefined): boolean;
  defaultTarget(channelConfig: TConfig | undefined): string | undefined;
  outboxKey(channelConfig: TConfig | undefined): string;
  setup?(ctx: ChannelSetupContext, args: string[], current?: TConfig): Promise<TConfig | undefined>;
  bind?(args: string[], current?: TConfig): Promise<TConfig>;
  doctor?(channelConfig: TConfig | undefined): Promise<ChannelDoctorResult>;
  connect(channelConfig: TConfig, handlers: ChannelHandlers): { connection: ChannelConnection; done: Promise<void> } | undefined;
}
