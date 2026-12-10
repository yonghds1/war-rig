import { createDecipheriv, createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';
import WebSocket from 'ws';
import type { AttachmentKind, IncomingAttachment } from '../../core/attachments.js';
import { PermanentNoticeError } from '../../core/outbox.js';
import type { ReplyCapability } from '../../sdk/channel.js';
import { WeComReplies } from './reply.js';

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
  /** Set by the authenticated channel adapter, never inferred from message text. */
  verifiedAudience?: { sender: string; kind: 'private' | 'group' };
  reply?: ReplyCapability;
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
const MAX_NOTICE_BYTES = 20_480;
const NOTICE_PART_INTERVAL_MS = 2_100;

function* noticeParts(text: string): Generator<string> {
  let start = 0;
  let offset = 0;
  let bytes = 0;
  // 按 Unicode 码点累计 UTF-8 字节，避免切断中文或 emoji 的代理对。
  // 直接切原字符串，不添加分片标记，拼接后必须与完整回答完全一致。
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > MAX_NOTICE_BYTES) {
      yield text.slice(start, offset);
      start = offset;
      bytes = 0;
    }
    offset += character.length;
    bytes += size;
  }
  yield text.slice(start);
}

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
    ...(user === undefined ? { sender: body.from.userid } : { verifiedAudience: { sender: body.from.userid, kind: 'private' } }),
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
  private pending = new Map<string, { resolve: (frame: Frame) => void; reject: (error: Error) => void }>();
  // 超时或发送失败后不能复用该 id；迟到 ACK 没有序列号可安全关联。
  private poisoned = new Set<string>();
  private ready = false;
  private disconnected?: Error;
  private replies = new WeComReplies(async (reqId, streamId, snapshot, finish) => {
    if (!this.ready) throw new Error('企微连接未就绪');
    await this.request('aibot_respond_msg', {
      msgtype: 'stream',
      stream: { id: streamId, content: snapshot.text, finish },
    }, reqId);
  });

  reply(reqId: string): ReplyCapability {
    if (!this.ready) throw new Error('企微连接未就绪');
    return this.replies.reply(reqId);
  }

  constructor(url = 'wss://openws.work.weixin.qq.com', private diagnostic: (text: string) => void = text => console.warn(text)) {
    this.socket = new WebSocket(url, {
      handshakeTimeout: 10000,
      perMessageDeflate: false,
    });
    this.socket.on('close', () => this.disconnect(new Error('企微 WebSocket 已断开')));
    this.socket.on('error', error => {
      this.disconnect(new Error(`企微 WebSocket 失败（${error.message}）`));
      this.socket.terminate();
    });
  }

  private disconnect(error: Error) {
    if (this.disconnected) return;
    this.disconnected = error;
    this.ready = false;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    this.replies.close(error);
    this.poisoned.clear();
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
        const replyMessage = message && frame.headers?.req_id
          ? { ...message, reply: this.replies.capture(frame.headers.req_id) }
          : message;
        if (replyMessage) {
          if (replyMessage.remoteImages?.length) {
            const remote = replyMessage.remoteImages;
            void downloadWeComImages(remote).then(
              attachments => {
                const { remoteImages: _removed, ...rest } = replyMessage;
                onMessage({ ...rest, attachments });
              },
              error => onImageError(replyMessage, error),
            );
          } else {
            onMessage(replyMessage);
          }
        } else if (this.ready && frame.cmd === 'aibot_msg_callback' && frame.body?.chattype === 'single' &&
            (user === undefined || frame.body?.from?.userid === user)) {
          this.diagnostic('忽略未支持的企微消息帧');
        } else if (frame.headers?.req_id && typeof frame.errcode === 'number') {
          this.pending.get(frame.headers.req_id)?.resolve(frame);
        }
      } catch { this.diagnostic('企微消息解析失败'); }
    });
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        this.socket.once('open', resolve);
        this.socket.on('error', error => reject(new Error(`企微 WebSocket 握手失败（${error.message}）`)));
        this.socket.once('close', () => reject(new Error('企微 WebSocket 在握手完成前关闭')));
      });
      await this.request('aibot_subscribe', { bot_id: botId, secret });
      if (this.disconnected) throw this.disconnected;
      this.ready = true;
      onReady?.();
      timer = setInterval(() => { void this.request('ping').catch(() => this.close()); }, 30000);
      await closed;
    } finally { clearInterval(timer); this.close(); }
  }
  close() {
    this.disconnect(new Error('企微连接已关闭'));
    if (this.socket.readyState === WebSocket.CONNECTING) this.socket.terminate();
    else this.socket.close();
  }
  async notify(chat: string, text: string, options?: { images?: string[] }): Promise<void> {
    let first = true;
    for (const content of noticeParts(text)) {
      // 仅长通知分片间节流，并等上一片确认；失败直接上抛，不吞错或重试。
      if (!first) await new Promise<void>(resolve => setTimeout(resolve, NOTICE_PART_INTERVAL_MS));
      await this.request('aibot_send_msg', { chatid: chat, msgtype: 'markdown', markdown: { content } });
      first = false;
    }
    for (const image of options?.images ?? []) {
      try {
        const mediaId = await this.uploadImage(image);
        await this.request('aibot_send_msg', { chatid: chat, msgtype: 'image', image: { media_id: mediaId } });
      } catch (error) {
        this.diagnostic(`企微图片发送失败：${error instanceof Error ? error.message.split('\n')[0] : '未知错误'}`);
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
  private async request(cmd: string, body?: object, requestId?: string): Promise<Frame> {
    const id = requestId ?? randomUUID();
    if (this.disconnected) throw this.disconnected;
    if (this.socket.readyState !== WebSocket.OPEN) throw new Error('企微 WebSocket 未连接');
    if (this.poisoned.has(id)) throw new Error('企微 req_id 已失效，不能复用');
    if (this.pending.has(id)) throw new Error('企微 req_id 已有请求等待确认');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const frame = await new Promise<Frame>((resolve, reject) => {
        const ambiguous = (error: Error) => {
          if (requestId) this.poisoned.add(id);
          reject(error);
        };
        timer = setTimeout(() => ambiguous(new Error(`企微 ${cmd} 超时`)), 10000);
        this.pending.set(id, { resolve, reject });
        try {
          this.socket.send(JSON.stringify({ cmd, headers: { req_id: id }, body }), error => {
            if (error) ambiguous(error);
          });
        } catch (error) { ambiguous(error instanceof Error ? error : new Error(String(error))); }
      });
      const code = frame.errcode;
      if (cmd === 'aibot_send_msg' && code === 45002) throw new PermanentNoticeError('企微拒绝任务通知：消息内容超长（45002）');
      if (code !== 0) throw new Error(`企微 ${cmd} 返回 ${code}`);
      return frame;
    } finally { clearTimeout(timer); this.pending.delete(id); }
  }
}
