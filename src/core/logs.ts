import { appendFile, mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stateDir, type Workspace } from '../sandbox/index.js';

const logDir = (ws: Workspace) => join(stateDir(ws), 'logs');

export async function openLog(ws: Workspace) {
  const dir = logDir(ws);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${Date.now()}-${randomUUID()}.jsonl`);
  let bytes = 0;
  let pending = Promise.resolve();
  let retained = 0;
  for (const name of (await readdir(dir)).filter(name => /^\d{13}-[\da-f-]+\.jsonl$/.test(name)).sort().reverse()) {
    const file = join(dir, name);
    const info = await stat(file).catch(() => undefined);
    if (!info) continue;
    retained += info.size;
    if (Date.now() - info.mtimeMs > 7 * 86400000 || retained > 9_000_000) await unlink(file);
  }
  return {
    record(event: string, task?: string) {
      const row = JSON.stringify({ time: new Date().toISOString(), event, task }) + '\n';
      bytes += Buffer.byteLength(row);
      if (bytes <= 1_000_000) pending = pending.then(() => appendFile(path, row, { mode: 0o600 }));
      void pending.catch(() => {});
    },
    flush: () => pending,
  };
}

export async function showLogs(ws: Workspace, follow: boolean, task?: string) {
  const dir = logDir(ws);
  const counts = new Map<string, number>();
  do {
    const files = (await readdir(dir).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    })).filter(name => /^\d{13}-[\da-f-]+\.jsonl$/.test(name)).sort();
    for (const name of task ? files : files.slice(-1)) {
      const lines = (await readFile(join(dir, name), 'utf8')).split('\n');
      lines.pop();
      for (const line of lines.slice(counts.get(name) ?? 0)) {
        const row = JSON.parse(line);
        if (!task || row.task === task) console.log(`${row.time} ${row.task ? `[${row.task}] ` : ''}${row.event}`);
      }
      counts.set(name, lines.length);
    }
    if (follow) await delay(500);
  } while (follow);
}
