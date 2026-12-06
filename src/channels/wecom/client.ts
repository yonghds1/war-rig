import { createDecipheriv, createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';
import WebSocket from 'ws';
import type { AttachmentKind, IncomingAttachment } from '../../core/attachments.js';
import { PermanentNoticeError } from '../../core/outbox.js';

export interface WeComMedia {
  kind: AttachmentKind;
  url: string;
  aeskey?: string;
  name?: string;
}

export type WeComImage = WeComMedia;

export interface Message {
  id: string;
  chat: string;
  text: string;
  attachments?: IncomingAttachment[];
  remoteImages?: WeComMedia[];
  sender?: string;
}

interface WeComMixedItem {
  msgtype?: string;
  text?: { content?: string };
  image?: { url?: string; aeskey?: string };
  file?: { url?: string; aeskey?: string; filename?: string; name?: string };
}

interface WeComContent {
  msgtype?: string;
  text?: { content?: string };
  image?: { url?: string; aeskey?: string };
  file?: { url?: string; aeskey?: string; filename?: string; name?: string };
  mixed?: { msg_item?: WeComMixedItem[] };
}

interface Frame {
  cmd?: string;
  errcode?: number;
  headers?: { req_id?: string };
  body?: WeComContent & {
    msgid?: string;
    chatid?: string;
    chattype?: string;
    from?: { userid?: string };
    quote?: WeComContent;
    upload_id?: string;
    media_id?: string;
  };
}

const MAX_REMOTE_MEDIA_BYTES = 10 * 1024 * 1024;

function extractWeComContent(content: WeComContent | undefined): { text: string; media: WeComMedia[] } {
  if (!content) return { text: '', media: [] };
  const media: WeComMedia[] = [];
  if (content.msgtype === 'text') {
    return { text: content.text?.content ?? '', media };
  }
  if (content.msgtype === 'image') {
    if (content.image?.url) {
      media.push({ kind: 'image', url: content.image.url, ...(content.image.aeskey ? { aeskey: content.image.aeskey } : {}) });
    }
    return { text: '', media };
  }
  if (content.msgtype === 'file') {
    if (content.file?.url) {
      const name = content.file.filename ?? content.file.name;
      media.push({
        kind: 'file',
        url: content.file.url,
        ...(content.file.aeskey ? { aeskey: content.file.aeskey } : {}),
        ...(name ? { name } : {}),
      });
    }
    return { text: '', media };
  }
  if (content.msgtype === 'mixed') {
    const items = content.mixed?.msg_item;
    if (!Array.isArray(items) || !items.length) return { text: '', media };
    const textParts: string[] = [];
    for (const item of items) {
      if (item.msgtype === 'text' && item.text?.content) textParts.push(item.text.content);
      else if (item.msgtype === 'image' && item.image?.url) {
        media.push({ kind: 'image', url: item.image.url, ...(item.image.aeskey ? { aeskey: item.image.aeskey } : {}) });
      } else if (item.msgtype === 'file' && item.file?.url) {
        const name = item.file.filename ?? item.file.name;
        media.push({
          kind: 'file',
          url: item.file.url,
          ...(item.file.aeskey ? { aeskey: item.file.aeskey } : {}),
          ...(name ? { name } : {}),
        });
      }
    }
    return { text: textParts.join('\n').trim(), media };
  }
  return { text: '', media };
}

export function incoming(frame: Frame, user: string | undefined): Message | undefined {
  const body = frame.body;
  if (frame.cmd !== 'aibot_msg_callback' || body?.chattype !== 'single' ||
    !body.from?.userid || (user !== undefined && body.from.userid !== user) || !body.msgid) return;

  const main = extractWeComContent(body);
  const quoted = extractWeComContent(body.quote);
  const remoteMedia = [...quoted.media, ...main.media];
  const text = quoted.text
    ? (main.text ? `[引用] ${quoted.text}\n${main.text}` : `[引用] ${quoted.text}`)
    : main.text;

  if (!text && !remoteMedia.length) return;

  return {
    id: body.msgid,
    chat: body.chatid || body.from.userid,
    text,
    ...(remoteMedia.length ? { remoteImages: remoteMedia } : {}),
    ...(user === undefined ? { sender: body.from.userid } : {}),
  };
}

export function decryptWeComMedia(encrypted: Buffer, aeskey: string): Buffer {
  const key = Buffer.from(aeskey.trim(), 'base64');
  if (key.length !== 32) throw new Error('企微媒体 aeskey 长度无效');
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

export async function downloadWeComImages(
  images: WeComMedia[],
  fetchImpl?: (url: string, init?: { signal?: AbortSignal }) => Promise<Response>,
): Promise<IncomingAttachment[]> {
  const attachments: IncomingAttachment[] = [];
  const dispatcher = fetchImpl ? undefined : new EnvHttpProxyAgent();
  try {
    for (const item of images) {
      const parsed = new URL(item.url);
      if (parsed.protocol !== 'https:') throw new Error('企微媒体地址必须为 HTTPS');
      const signal = AbortSignal.timeout(15000);
      const response = fetchImpl
        ? await fetchImpl(item.url, { signal })
        : await undiciFetch(item.url, { signal, dispatcher }) as unknown as Response;
      if (!response.ok) throw new Error(`企微媒体下载失败（HTTP ${response.status}）`);
      const raw = Buffer.from(await response.arrayBuffer());
      if (raw.length > MAX_REMOTE_MEDIA_BYTES) throw new Error('企微媒体超过 10MB 上限');
      const data = item.aeskey ? decryptWeComMedia(raw, item.aeskey) : raw;
      attachments.push({
        kind: item.kind ?? 'image',
        data,
        ...(item.name ? { name: item.name } : {}),
      });
    }
    return attachments;
  } finally {
    await dispatcher?.destroy();
  }
}

export const downloadWeComMedia = downloadWeComImages;

export class WeCom {
  private socket: WebSocket;
  private pending = new Map<string, (frame: Frame) => void>();
  private ready = false;

  constructor(url = 'wss://openws.work.weixin.qq.com') {
    this.socket = new WebSocket(url, {
      handshakeTimeout: 10000,
      perMessageDeflate: false,
    });
  }

  async run(
    botId: string,
    secret: string,
    user: string | undefined,
    onMessage: (message: Message) => void,
    onReady?: () => void,
    onImageError: (message: Message, error: unknown) => void = (_msg, err) => console.error('企微媒体下载失败', err),
  ) {
    const closed = new Promise<void>(resolve => this.socket.addEventListener('close', () => resolve(), { once: true }));
    this.socket.addEventListener('message', event => {
      if (typeof event.data !== 'string') return;
      try {
        const frame = JSON.parse(event.data) as Frame;
        const message = this.ready ? incoming(frame, user) : undefined;
        if (message) {
          if (message.remoteImages?.length) {
            const remote = message.remoteImages;
            void downloadWeComImages(remote).then(
              attachments => {
                const { remoteImages: _removed, ...rest } = message;
                onMessage({ ...rest, attachments });
              },
              error => onImageError(message, error),
            );
          } else {
            onMessage(message);
          }
        } else if (this.ready && frame.cmd === 'aibot_msg_callback' && frame.body?.chattype === 'single' &&
            (user === undefined || frame.body?.from?.userid === user)) {
          console.warn('忽略未支持的企微消息帧', { msgtype: frame.body?.msgtype, keys: Object.keys(frame.body ?? {}) });
        } else if (frame.headers?.req_id && typeof frame.errcode === 'number') {
          this.pending.get(frame.headers.req_id)?.(frame);
        }
      } catch { console.error('企微消息解析失败'); }
    });
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        this.socket.once('open', resolve);
        this.socket.on('error', error => reject(new Error(`企微 WebSocket 握手失败（${error.message}）`)));
        this.socket.once('close', () => reject(new Error('企微 WebSocket 在握手完成前关闭')));
      });
      await this.request('aibot_subscribe', { bot_id: botId, secret });
      this.ready = true;
      onReady?.();
      timer = setInterval(() => { void this.request('ping').catch(() => this.close()); }, 30000);
      await closed;
    } finally { clearInterval(timer); this.close(); }
  }
  close() { this.ready = false; this.socket.close(); }
  async send(chat: string, text: string, options?: { images?: string[] }): Promise<void> {
    await this.request('aibot_send_msg', { chatid: chat, msgtype: 'markdown', markdown: { content: text } });
    for (const image of options?.images ?? []) {
      try {
        const mediaId = await this.uploadImage(image);
        await this.request('aibot_send_msg', { chatid: chat, msgtype: 'image', image: { media_id: mediaId } });
      } catch (error) {
        console.warn(`企微图片发送失败（${image}）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  private async uploadImage(filePath: string): Promise<string> {
    const buf = await readFile(filePath);
    const chunkSize = 512 * 1024;
    const totalChunks = Math.max(1, Math.ceil(buf.length / chunkSize));
    const init = await this.request('aibot_upload_media_init', {
      type: 'image',
      filename: basename(filePath),
      total_size: buf.length,
      total_chunks: totalChunks,
      md5: createHash('md5').update(buf).digest('hex'),
    });
    const uploadId = init.body?.upload_id;
    if (!uploadId) throw new Error('企微图片上传初始化失败：缺少 upload_id');
    for (let index = 0; index < totalChunks; index++) {
      const chunk = buf.subarray(index * chunkSize, (index + 1) * chunkSize);
      await this.request('aibot_upload_media_chunk', {
        upload_id: uploadId,
        chunk_index: index,
        base64_data: chunk.toString('base64'),
      });
    }
    const finish = await this.request('aibot_upload_media_finish', { upload_id: uploadId });
    const mediaId = finish.body?.media_id;
    if (!mediaId) throw new Error('企微图片上传完成失败：缺少 media_id');
    return mediaId;
  }
  private async request(cmd: string, body?: object): Promise<Frame> {
    const id = randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const frame = await new Promise<Frame>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`企微 ${cmd} 超时`)), 10000);
        this.pending.set(id, resolve);
        this.socket.send(JSON.stringify({ cmd, headers: { req_id: id }, body }));
      });
      const code = frame.errcode;
      if (cmd === 'aibot_send_msg' && code === 45002) throw new PermanentNoticeError('企微拒绝任务通知：消息内容超长（45002）');
      if (code !== 0) throw new Error(`企微 ${cmd} 返回 ${code}`);
      return frame;
    } finally { clearTimeout(timer); this.pending.delete(id); }
  }
}
