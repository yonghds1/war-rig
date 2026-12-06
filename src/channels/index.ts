import { getChannelConfig, home, save, setChannelConfig, type Config } from '../core/config.js';
import { prompt } from '../core/prompt.js';
import { CHANNEL_API_VERSION, type ChannelPlugin } from '../sdk/channel.js';
import { wecomChannel } from './wecom/index.js';

export type * from './types.js';

export const CHANNELS: ChannelPlugin[] = [];

export function listChannels(): ChannelPlugin[] {
  return [...CHANNELS];
}

export function registerChannel<TConfig extends Record<string, unknown>>(plugin: ChannelPlugin<TConfig>): void {
  if (plugin.apiVersion !== undefined && plugin.apiVersion !== CHANNEL_API_VERSION) {
    throw new Error(`渠道 ${plugin.id} 的 API 版本不兼容：${plugin.apiVersion}`);
  }
  if (getChannelPlugin(plugin.id)) throw new Error(`渠道已注册：${plugin.id}`);
  CHANNELS.push(plugin);
}

export function unregisterChannel(id: string): void {
  if (isBuiltinChannel(id)) throw new Error(`不能移除内置渠道：${id}`);
  const index = CHANNELS.findIndex(channel => channel.id === id);
  if (index >= 0) CHANNELS.splice(index, 1);
}

export function isBuiltinChannel(id: string): boolean {
  return id === wecomChannel.id;
}

export function getChannelPlugin(id: string): ChannelPlugin | undefined {
  return CHANNELS.find(channel => channel.id === id);
}

export function resolveConfiguredChannel(settings: Config): ChannelPlugin | undefined {
  const active = settings.activeChannel ? getChannelPlugin(settings.activeChannel) : undefined;
  if (active?.isConfigured(getChannelConfig(settings, active.id))) return active;
  return CHANNELS.find(channel => channel.isConfigured(getChannelConfig(settings, channel.id)));
}

export async function chooseChannel(settings: Config, ask = prompt): Promise<void> {
  const configured = resolveConfiguredChannel(settings);
  if (configured) {
    console.log(`已配置${configured.label}。需要换绑时可运行 rig channel setup ${configured.id}。`);
    return;
  }
  if (process.stdin.isTTY && process.stdout.isTTY) {
    const channels = listChannels();
    if (channels.length) {
      const choices = channels.map((channel, index) => `[${index + 1}] ${channel.label}`).join(' ');
      while (true) {
        const choice = (await ask(`绑定聊天渠道 [0/Enter] 跳过 ${choices}: `)).trim();
        if (!choice || choice === '0') break;
        const index = Number(choice);
        const plugin = Number.isInteger(index) && index >= 1 ? channels[index - 1] : undefined;
        if (!plugin) {
          console.log(`请输入 0-${channels.length} 或直接回车。`);
          continue;
        }
        if (!plugin.setup) {
          console.log(`${plugin.label}不支持交互配置。`);
          break;
        }
        try {
          const value = await plugin.setup({ prompt: ask }, [], getChannelConfig(settings, plugin.id));
          if (value) {
            setChannelConfig(settings, plugin.id, value);
            await save(home, 'config.json', settings);
            console.log(`${plugin.label}已配置。运行 rig start 开始接收消息。`);
            return;
          }
        } catch (error) {
          console.error(error instanceof Error ? error.message : `${plugin.label}配置失败`);
        }
        break;
      }
    }
  }
  console.log('Agent 初始化完成。稍后可运行 rig channel setup 绑定聊天渠道。');
}

registerChannel(wecomChannel);
