import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { home, save, type Config } from '../../core/config.js';
import { WeCom, type Message } from './client.js';

import { scanWeCom } from './qr.js';

const guide = 'https://open.work.weixin.qq.com/help2/pc/21657';
const pairLifetime = 60_000;

export async function prompt(label: string, hidden = false) {
  const output = hidden ? new Writable({ write(_chunk, _encoding, done) { done(); } }) : process.stdout;
  const terminal = createInterface({ input: process.stdin, output, terminal: true });
  const signal = new AbortController();
  terminal.once('close', () => signal.abort());
  terminal.once('SIGINT', () => terminal.close());
  if (hidden) process.stdout.write(label);
  try { return (await terminal.question(hidden ? '' : label, { signal: signal.signal })).trim(); }
  catch (error) {
    if (!signal.signal.aborted) throw error;
    return '';
  } finally {
    terminal.close();
    if (hidden) process.stdout.write('\n');
  }
}

export function pairOwner(message: Message, expiresAt: number, now = Date.now()) {
  if (now >= expiresAt || !/^hi[\s,_-]+rig$/.test(message.text.normalize('NFKC').trim().toLowerCase())) return;
  return message.sender;
}

async function credentials(manual: boolean) {
  if (manual) {
    console.log(`企微长连接机器人创建指南 ${guide}`);
    const botId = await prompt('Bot ID: ');
    if (!botId) return;
    const secret = await prompt('Secret（隐藏输入）: ', true);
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

export async function setupWeCom(settings: Config, manual = false) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在交互终端运行 rig wecom setup');
  const bot = await credentials(manual);
  if (!bot) return false;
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
    timer = setTimeout(() => reject(new Error('配对窗口已关闭，请重新运行 rig wecom setup')), pairLifetime);
    console.log('请确保机器人仅对本人可见，然后在 1 分钟内向机器人私聊发送 hi rig');
  });
  try {
    const owner = await Promise.race([match, run.then(() => { throw new Error('企微连接已断开，请重新配对'); })]);
    await save(home, 'config.json', { ...settings, wecom: { botId, ...owner, secret } });
    console.log('企业微信已绑定。运行 rig start 开始接收私聊。');
    return true;
  } finally {
    process.off('SIGINT', interrupted);
    process.off('SIGTERM', interrupted);
    clearTimeout(timer);
    connection.close();
  }
}

export async function chooseChannel(settings: Config, ask = prompt) {
  if (settings.wecom) {
    console.log('已配置企业微信。需要换绑时可运行 rig wecom setup。');
    return;
  }
  if (process.stdin.isTTY && process.stdout.isTTY) {
    while (true) {
      const choice = await ask('绑定聊天渠道 [0/Enter] 跳过 [1] 企业微信 [2] 飞书（暂未支持）: ');
      if (choice === '1') {
        try { if (await setupWeCom(settings)) return; }
        catch (error) { console.error(error instanceof Error ? error.message : '企业微信配对失败'); }
        break;
      }
      if (choice === '2') console.log('飞书接入暂未开放。');
      else if (!choice || choice === '0') break;
      else console.log('请输入 0、1、2 或直接回车。');
    }
  }
  console.log('Agent 初始化完成。稍后可运行 rig wecom setup 绑定企业微信。');
}
