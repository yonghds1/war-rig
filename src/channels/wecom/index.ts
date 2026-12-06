import type { Config } from '../../core/config.js';
import type { ChannelHandlers, ChannelPlugin } from '../types.js';
import { WeCom } from './client.js';

export const wecomChannel: ChannelPlugin = {
  id: 'wecom',
  label: '企微',
  isConfigured(settings: Config) {
    const secret = process.env.RIG_WECOM_SECRET || settings.wecom?.secret;
    return Boolean(settings.wecom && secret);
  },
  connect(settings: Config, handlers: ChannelHandlers) {
    const binding = settings.wecom;
    const secret = process.env.RIG_WECOM_SECRET || binding?.secret;
    if (!binding || !secret) return undefined;
    const client = new WeCom();
    const done = client.run(
      binding.botId,
      secret,
      binding.user,
      handlers.onMessage,
      handlers.onReady,
      handlers.onImageError,
    );
    return { connection: client, done };
  },
};
