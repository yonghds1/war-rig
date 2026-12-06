import { home, save, setChannelConfig, type Config } from '../../core/config.js';
import { prompt } from '../../core/prompt.js';
import type { ChannelSetupContext } from '../../sdk/channel.js';
import type { WeComConfig } from './index.js';
import { WeCom, type Message } from './client.js';
import { scanWeCom } from './qr.js';

export { prompt } from '../../core/prompt.js';

const guide = 'https://open.work.weixin.qq.com/help2/pc/21657';
const pairLifetime = 60_000;

export function pairOwner(message: Message, expiresAt: number, now = Date.now()) {
  if (now >= expiresAt || !/^hi[\s,_-]+rig$/.test(message.text.normalize('NFKC').trim().toLowerCase())) return;
  return message.sender;
}

async function credentials(ctx: ChannelSetupContext, manual: boolean) {
  if (manual) {
    console.log(`企微长连接机器人创建指南 ${guide}`);
    const botId = await ctx.prompt('Bot ID: ');
    if (!botId) return;
    const secret = await ctx.prompt('Secret（隐藏输入）: ', true);
    if (secret) return { botId, secret };
    return;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try { return await scanWeCom(controller.signal); }
  finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

export async function pairWeCom(ctx: ChannelSetupContext, manual: boolean): Promise<WeComConfig | undefined> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在交互终端运行 rig channel setup wecom');
  const bot = await credentials(ctx, manual);
  if (!bot) return;
  const { botId, secret } = bot;

  const connection = new WeCom();
  let accept!: (owner: { user: string; chat: string }) => void;
  let reject!: (error: Error) => void;
  const match = new Promise<{ user: string; chat: string }>((resolve, fail) => {
    accept = resolve;
    reject = fail;
  });
  let expiresAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const interrupted = () => reject(new Error('已取消企业微信配对'));
  process.once('SIGINT', interrupted);
  process.once('SIGTERM', interrupted);
  const run = connection.run(botId, secret, undefined, message => {
    const user = pairOwner(message, expiresAt);
    if (user) {
      expiresAt = 0;
      accept({ user, chat: message.chat });
    }
  }, () => {
    expiresAt = Date.now() + pairLifetime;
    timer = setTimeout(() => reject(new Error('配对窗口已关闭，请重新运行 rig channel setup wecom')), pairLifetime);
    console.log('请确保机器人仅对本人可见，然后在 1 分钟内向机器人私聊发送 hi rig');
  });
  try {
    const owner = await Promise.race([match, run.then(() => { throw new Error('企微连接已断开，请重新配对'); })]);
    return { botId, ...owner, secret };
  } finally {
    process.off('SIGINT', interrupted);
    process.off('SIGTERM', interrupted);
    clearTimeout(timer);
    connection.close();
  }
}

export async function setupWeCom(settings: Config, manual = false) {
  const binding = await pairWeCom({ prompt }, manual);
  if (!binding) return false;
  setChannelConfig(settings, 'wecom', binding);
  await save(home, 'config.json', settings);
  console.log('企业微信已绑定。运行 rig start 开始接收私聊。');
  return true;
}
