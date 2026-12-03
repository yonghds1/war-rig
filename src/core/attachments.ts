import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { stateDir, type Workspace } from '../sandbox/index.js';

export type AttachmentKind = 'image' | 'file';

export interface IncomingAttachment {
  kind: AttachmentKind;
  sourcePath?: string;
  data?: Buffer;
  mimeType?: string;
  name?: string;
}

export interface StoredAttachment {
  id: string;
  kind: AttachmentKind;
  mimeType: string;
  name?: string;
  hostPath: string;
  containerPath: string;
  bytes: number;
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_FILES = 100;

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

export function detectImageMime(buffer: Buffer): string | undefined {
  if (buffer.length >= 8 &&
      buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
      buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.length >= 6 &&
      (buffer.subarray(0, 6).toString('ascii') === 'GIF87a' || buffer.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    return 'image/gif';
  }
  if (buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

function safeExt(name?: string): string {
  const raw = name ? extname(name).slice(1).toLowerCase() : '';
  return /^[a-z0-9]{1,10}$/.test(raw) ? raw : 'bin';
}

export async function pruneAttachments(
  dir: string,
  options: { now?: number; maxAgeMs?: number; maxFiles?: number } = {},
): Promise<number> {
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  const entries: { path: string; mtimeMs: number }[] = [];
  let removed = 0;
  for (const name of names) {
    const full = join(dir, name);
    const info = await stat(full).catch(() => undefined);
    if (!info?.isFile()) continue;
    if (now - info.mtimeMs > maxAgeMs) {
      await unlink(full).catch(() => {});
      removed++;
    } else {
      entries.push({ path: full, mtimeMs: info.mtimeMs });
    }
  }
  if (entries.length > maxFiles) {
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const old of entries.slice(0, entries.length - maxFiles)) {
      await unlink(old.path).catch(() => {});
      removed++;
    }
  }
  return removed;
}

export async function stageAttachment(ws: Workspace, input: IncomingAttachment): Promise<StoredAttachment> {
  if (input.kind !== 'image' && input.kind !== 'file') {
    throw new Error(`不支持的附件类型：${input.kind}`);
  }
  const maxBytes = input.kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
  let buffer: Buffer;
  if (input.data) {
    buffer = input.data;
  } else if (input.sourcePath) {
    const info = await stat(input.sourcePath).catch(() => {
      throw new Error(`附件文件不存在：${input.sourcePath}`);
    });
    if (!info.isFile()) throw new Error(`附件路径不是文件：${input.sourcePath}`);
    if (info.size > maxBytes) throw new Error(`附件超过 10MB 上限：${input.sourcePath}`);
    buffer = await readFile(input.sourcePath);
  } else {
    throw new Error('附件缺少数据或路径');
  }
  if (buffer.length === 0) throw new Error('附件文件内容为空');
  if (buffer.length > maxBytes) throw new Error('附件超过 10MB 上限');

  let mimeType: string;
  let ext: string;
  let prefix: string;
  if (input.kind === 'image') {
    const detected = detectImageMime(buffer);
    if (!detected || !MIME_TO_EXT[detected]) {
      throw new Error('仅支持 PNG、JPEG、GIF 或 WebP 格式图片');
    }
    mimeType = detected;
    ext = MIME_TO_EXT[detected];
    prefix = 'img';
  } else {
    mimeType = input.mimeType || 'application/octet-stream';
    ext = safeExt(input.name ?? input.sourcePath);
    prefix = 'file';
  }

  const id = `${prefix}-${randomUUID().slice(0, 8)}`;
  const filename = `${id}.${ext}`;
  const dir = join(stateDir(ws), 'agent-home', 'attachments');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await pruneAttachments(dir).catch(() => {});
  const hostPath = join(dir, filename);
  await writeFile(hostPath, buffer, { mode: 0o600, flag: 'wx' });
  return {
    id,
    kind: input.kind,
    mimeType,
    ...(input.name ? { name: input.name } : {}),
    hostPath,
    containerPath: `/rig-agent/attachments/${filename}`,
    bytes: buffer.length,
  };
}

export async function stageAttachments(ws: Workspace, inputs: IncomingAttachment[] | undefined): Promise<StoredAttachment[]> {
  if (!inputs?.length) return [];
  const staged: StoredAttachment[] = [];
  for (const input of inputs) {
    staged.push(await stageAttachment(ws, input));
  }
  return staged;
}

export function parseAskArgs(args: string[]): { text: string; images: IncomingAttachment[] } {
  const images: IncomingAttachment[] = [];
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--image' || arg === '-i') {
      const path = args[++i];
      if (!path || path.startsWith('-')) throw new Error('用法：rig ask [-i <图片路径>]... <消息>');
      images.push({ kind: 'image', sourcePath: path });
      continue;
    }
    words.push(arg);
  }
  return { text: words.join(' ').trim(), images };
}

export function parseInteractiveInput(line: string): {
  text: string;
  paste?: boolean;
  attachments?: IncomingAttachment[];
} {
  const trimmed = line.trim();
  const pasteMatch = /^\/paste(?:\s+(.*))?$/u.exec(trimmed);
  if (pasteMatch) {
    return { text: (pasteMatch[1] ?? '').trim(), paste: true };
  }
  const match = /^\/(?:image|img)\s+(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+(.*))?$/u.exec(trimmed);
  if (!match) return { text: line };
  const sourcePath = match[1] ?? match[2] ?? match[3];
  const prompt = (match[4] ?? '').trim();
  return {
    text: prompt,
    attachments: [{ kind: 'image', sourcePath }],
  };
}
