import type { IncomingAttachment } from '../core/attachments.js';

export const CHANNEL_API_VERSION = 1;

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

export interface ChannelMessage {
  id: string;
  chat: string;
  text: string;
  attachments?: IncomingAttachment[];
  sender?: string;
  channelId?: string;
}

export interface ChannelConnection {
  send: (chat: string, text: string, options?: ChannelSendOptions) => Promise<void>;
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
  apiVersion?: number;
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
