import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChannelConnection, ChannelMessage, ChannelPlugin } from '../channels/index.js';
import { wecomChannel, type WeComConfig } from '../channels/wecom/index.js';
import type { ChannelHandlers } from '../sdk/channel.js';
import { getChannelConfig, home, type Config } from '../core/config.js';
import { TaskOutbox } from '../core/outbox.js';
import type { HostEventBus } from './events.js';

export type ChannelListenerDeps = {
  plugin: ChannelPlugin;
  settings: Config;
  bus: HostEventBus;
  record: (text: string) => void;
  onMessage: (message: ChannelMessage) => void;
  aborted: () => boolean;
  signal?: AbortSignal;
};

export type ChannelListener = {
  start: () => Promise<void>;
  connection: () => ChannelConnection | undefined;
  online: () => boolean;
  outbox: TaskOutbox;
  flushNotices: () => void;
};

// 渠道连接、在线状态、outbox 补发集中在这里；UI 只渲染事件。
export function createChannelListener(deps: ChannelListenerDeps): ChannelListener | undefined {
  const { plugin, settings, bus, record, onMessage, aborted, signal } = deps;
  const config = getChannelConfig(settings, plugin.id);
  if (config === undefined) return undefined;
  const outbox = new TaskOutbox(join(home, 'outbox', plugin.outboxKey(config)));
  let channel: ChannelConnection | undefined;
  let online = false;
  let flushing: Promise<void> | undefined;
  let dirty = false;
  const flushNotices = () => {
    dirty = true;
    if (!channel || !online || flushing) return;
    const connection = channel;
    dirty = false;
    flushing = outbox.flush(async notice => {
      if (connection !== channel || !online || aborted()) throw new Error(`${plugin.label}不在线`);
      await connection.notify(notice.chat, notice.text);
    }).catch(() => { record(`${plugin.label}任务通知待补发`); }).finally(() => {
      flushing = undefined;
      if (dirty) flushNotices();
    });
  };

  const start = async () => {
    while (!aborted()) {
      const handlers: ChannelHandlers = {
        onMessage,
        onReady: () => {
          online = true;
          bus.emit({ kind: 'channel.state', channelId: plugin.label, state: 'ready' });
          record(`${plugin.label}已连接`);
          flushNotices();
        },
        onImageError: (message, error) => {
          const detail = error instanceof Error ? error.message.split('\n')[0] : '未知错误';
          if (aborted()) return;
          bus.emit({ kind: 'channel.notice', channelId: plugin.label, detail: `图片处理失败：${detail}` });
          record(`${plugin.label}图片下载或解密失败：${detail}`);
          void channel?.notify(message.chat, `图片接收失败：${detail}`).catch(() => {});
        },
      };
      const started = plugin.id === wecomChannel.id && plugin.connect === wecomChannel.connect
        ? wecomChannel.connect(config as WeComConfig, handlers, record)
        : plugin.connect(config, handlers);
      if (!started) break;
      channel = started.connection;
      try {
        await started.done;
        online = false;
        if (!aborted()) bus.emit({ kind: 'channel.state', channelId: plugin.label, state: 'offline' });
      } catch {
        online = false;
        if (aborted()) break;
        bus.emit({ kind: 'channel.state', channelId: plugin.label, state: 'error', detail: '连接失败，稍后重试' });
        record(`${plugin.label}连接或订阅失败`);
      }
      if (aborted()) break;
      await delay(3000, undefined, signal ? { signal } : undefined).catch(() => {});
    }
  };

  return { start, connection: () => channel, online: () => online, outbox, flushNotices };
}
