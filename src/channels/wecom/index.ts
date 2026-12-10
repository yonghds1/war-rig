import { createHash } from 'node:crypto';
import { CHANNEL_API_VERSION, type ChannelPlugin } from '../../sdk/channel.js';
import { WeCom } from './client.js';
import { pairWeCom } from './setup.js';

export type WeComConfig = { botId: string; user: string; chat?: string; secret?: string };

export const wecomChannel = {
  apiVersion: CHANNEL_API_VERSION,
  id: 'wecom',
  label: '企微',
  description: '企业微信长连接机器人私聊',
  capabilities: { images: true, files: false, richText: true },
  isConfigured(channelConfig) {
    const secret = process.env.RIG_WECOM_SECRET || channelConfig?.secret;
    return Boolean(channelConfig?.botId && channelConfig.user && secret);
  },
  defaultTarget(channelConfig) {
    return channelConfig?.chat ?? channelConfig?.user;
  },
  outboxKey(channelConfig) {
    return createHash('sha256').update(JSON.stringify([channelConfig?.botId, channelConfig?.user])).digest('hex');
  },
  setup(ctx, args) {
    return pairWeCom(ctx, args.includes('--manual'));
  },
  async bind(args, current) {
    const [botId, user, ...extra] = args;
    if (!botId || !user || extra.length) throw new Error('用法：rig channel bind wecom <bot-id> <owner-user-id>');
    return { botId, user, ...(botId === current?.botId && current.secret ? { secret: current.secret } : {}) };
  },
  async doctor(channelConfig) {
    return this.isConfigured(channelConfig)
      ? { ok: true, message: '已配置，运行 rig start 检查连接' }
      : { ok: false, message: '缺少 Bot ID、接收用户或 Secret，请运行 rig channel setup wecom，或配置 RIG_WECOM_SECRET' };
  },
  connect(channelConfig, handlers, diagnostic?: (text: string) => void) {
    const secret = process.env.RIG_WECOM_SECRET || channelConfig?.secret;
    if (!this.isConfigured(channelConfig) || !secret) return undefined;
    const client = new WeCom(undefined, diagnostic);
    const done = client.run(
      channelConfig.botId,
      secret,
      channelConfig.user,
      message => handlers.onMessage({ ...message, channelId: 'wecom' }),
      handlers.onReady,
      (message, error) => handlers.onImageError?.({ ...message, channelId: 'wecom' }, error),
    );
    return { connection: client, done };
  },
} satisfies ChannelPlugin<WeComConfig>;
