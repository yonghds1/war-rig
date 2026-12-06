import { setTimeout as delay } from 'node:timers/promises';
import QRCode from 'qrcode';
import { anySignal } from '../../core/signal.js';

// Compatibility with the QR flow used by @wecom/wecom-openclaw-cli 1.1.1.
const origin = 'https://work.weixin.qq.com';

export async function scanWeCom(signal: AbortSignal, show = console.log, request = fetch, pause = delay) {
  const deadline = anySignal([signal, AbortSignal.timeout(300000)]);
  async function get(url: URL) {
    const response = await request(url, { signal: anySignal([deadline, AbortSignal.timeout(10000)]), redirect: 'error' });
    if (!response.ok) throw new Error(`企微扫码服务返回 HTTP ${response.status}`);
    return (await response.json()).data;
  }
  const generate = new URL('/ai/qc/generate', origin);
  generate.searchParams.set('source', 'wecom-cli');
  generate.searchParams.set('plat', String({ darwin: 1, win32: 2, linux: 3 }[process.platform as 'darwin' | 'win32' | 'linux'] ?? 0));
  try {
    const session = await get(generate);
    if (typeof session?.scode !== 'string' || !session.scode || typeof session.auth_url !== 'string' || !session.auth_url) {
      throw new Error('企业微信未返回有效的扫码会话');
    }
    const page = new URL('/ai/qc/gen', origin);
    page.searchParams.set('source', 'wecom-cli');
    page.searchParams.set('scode', session.scode);
    show(await QRCode.toString(session.auth_url, { type: 'terminal', small: true }));
    show(`请使用企业微信扫码，或打开此链接查看二维码\n${page.href}`);
    const query = new URL('/ai/qc/query_result', origin);
    query.searchParams.set('scode', session.scode);
    while (true) {
      const result = await get(query);
      if (result?.status === 'success') {
        const bot = result.bot_info;
        if (typeof bot?.botid !== 'string' || !bot.botid || typeof bot.secret !== 'string' || !bot.secret) {
          throw new Error('扫码完成，但企业微信未返回机器人凭证');
        }
        return { botId: bot.botid, secret: bot.secret };
      }
      await pause(3000, undefined, { signal: deadline });
    }
  } catch (error) {
    if (signal.aborted) throw new Error('已取消企业微信扫码');
    if (deadline.aborted) throw new Error('企业微信扫码超时，请重新运行 rig channel setup wecom');
    throw error;
  }
}
