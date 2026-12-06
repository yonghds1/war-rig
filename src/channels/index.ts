import type { Config } from '../core/config.js';
import type { ChannelPlugin } from './types.js';
import { wecomChannel } from './wecom/index.js';

export type { ChannelConnection, ChannelHandlers, ChannelMessage, ChannelPlugin } from './types.js';

export const CHANNELS: ChannelPlugin[] = [
  wecomChannel,
];

export function resolveConfiguredChannel(settings: Config): ChannelPlugin | undefined {
  return CHANNELS.find(channel => channel.isConfigured(settings));
}
