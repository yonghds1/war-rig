import { mkdir, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { save } from './config.js';

export type TaskNotice = { chat: string; text: string };

export class PermanentNoticeError extends Error {}

export function taskNoticeSummary(text: string, limit = 1800) {
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  const taskId = text.match(/任务 ([a-f0-9-]{36})/)?.[1];
  const suffix = taskId ? `\n… 完整结果请在宿主机运行 rig task ${taskId}` : '\n… 通知已缩短，请查看宿主机终端。';
  const budget = limit - Buffer.byteLength(suffix, 'utf8');
  let summary = '';
  let used = 0;
  for (const char of text) {
    used += Buffer.byteLength(char, 'utf8');
    if (used > budget) break;
    summary += char;
  }
  return summary + suffix;
}

// One consumer per Rig process; an unacknowledged send may be delivered again.
export class TaskOutbox {
  private writing = Promise.resolve();
  private flushing?: Promise<void>;
  private lastTime = 0;
  private sequence = 0;

  constructor(private dir: string) {}

  push(notice: TaskNotice) {
    const next = this.writing.catch(() => {}).then(async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      this.lastTime = Math.max(Date.now(), this.lastTime);
      const name = `${this.lastTime}-${process.pid}-${String(this.sequence++).padStart(9, '0')}.json`;
      await save(this.dir, name, notice);
    });
    this.writing = next;
    return next;
  }

  flush(send: (notice: TaskNotice) => Promise<void>) {
    if (this.flushing) return this.flushing;
    this.flushing = this.writing.catch(() => {}).then(async () => {
      const files = await readdir(this.dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      for (const name of files.filter(name => /^\d{13}-\d+-\d{9}\.json$/.test(name)).sort()) {
        const path = join(this.dir, name);
        const raw = await readFile(path, 'utf8');
        try {
          let notice: TaskNotice;
          try { notice = JSON.parse(raw) as TaskNotice; }
          catch { throw new PermanentNoticeError('待发记录格式无效'); }
          if (!notice || typeof notice.chat !== 'string' || !notice.chat || typeof notice.text !== 'string' || !notice.text) {
            throw new PermanentNoticeError('待发记录缺少目标或内容');
          }
          await send(notice);
        } catch (error) {
          if (!(error instanceof PermanentNoticeError)) throw error;
          const rejected = join(this.dir, 'rejected');
          await save(rejected, `${name}.reason`, { reason: error.message, rejectedAt: new Date().toISOString() });
          await rename(path, join(rejected, name));
          continue;
        }
        await unlink(path);
      }
    }).finally(() => { this.flushing = undefined; });
    return this.flushing;
  }
}
