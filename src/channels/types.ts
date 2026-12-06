import type { IncomingAttachment } from '../core/attachments.js';
import type { Config } from '../core/config.js';

export interface ChannelMessage {
  id: string;
  chat: string;
  text: string;
  attachments?: IncomingAttachment[];
  sender?: string;
}

export interface ChannelConnection {
  send: (chat: string, text: string, options?: { images?: string[] }) => Promise<void>;
  close: () => void;
}

export interface ChannelHandlers {
  onMessage: (message: ChannelMessage) => void;
  onReady?: () => void;
  onImageError?: (message: ChannelMessage, error: unknown) => void;
}

export interface ChannelPlugin {
  id: string;
  label: string;
  isConfigured: (settings: Config) => boolean;
  connect: (settings: Config, handlers: ChannelHandlers) => { connection: ChannelConnection; done: Promise<void> } | undefined;
}
