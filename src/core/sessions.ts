import { readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { read, save } from './config.js';
import type { Provider } from '../agents/runtime.js';

export type SessionBinding = { id: string; provider: Provider; model?: string; title?: string; updatedAt?: string };
export type LocalSession = { uid: string; binding: SessionBinding; legacy?: boolean };
export const validSession = (id: string) => id === 'local' || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
export const sessionFile = (id: string) => `session-${id}.json`;
function validBinding(value: unknown): value is SessionBinding {
  const b = value as SessionBinding | null;
  return !!b && typeof b.id === 'string' && !!b.id.trim() && ['codex', 'claude'].includes(b.provider) &&
    (b.model === undefined || typeof b.model === 'string') && (b.title === undefined || typeof b.title === 'string') &&
    (b.updatedAt === undefined || typeof b.updatedAt === 'string');
}
async function bindingAt(file: string) {
  try { const b = await read<unknown>(file, null); return validBinding(b) ? b : undefined; }
  catch (error) { if (error instanceof SyntaxError) return undefined; throw error; }
}
export async function localSessions(dir: string): Promise<LocalSession[]> {
  const files = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const sessions: LocalSession[] = [];
  for (const file of files) {
    const uid = /^session-(.+)\.json$/.exec(file)?.[1];
    if (!uid || !validSession(uid)) continue;
    const binding = await bindingAt(join(dir, file));
    if (binding) sessions.push({ uid, binding });
  }
  sessions.sort((a, b) => (b.binding.updatedAt ?? '').localeCompare(a.binding.updatedAt ?? ''));
  const legacy = await bindingAt(join(dir, 'session.json'));
  if (legacy && !sessions.some(s => s.binding.id === legacy.id && s.binding.provider === legacy.provider)) {
    sessions.push({ uid: 'legacy', binding: legacy, legacy: true });
  }
  return sessions;
}

// Explicit selection only. Never overwrite the old shared/channel binding.
export async function importLegacySession(dir: string, selected: LocalSession): Promise<LocalSession> {
  if (!selected.legacy) return selected;
  const current = await bindingAt(join(dir, 'session.json'));
  if (!current || current.id !== selected.binding.id || current.provider !== selected.binding.provider) throw new Error('旧版会话已变化，请重新打开恢复列表');
  const existing = (await localSessions(dir)).find(s => !s.legacy && s.binding.id === current.id && s.binding.provider === current.provider);
  if (existing) return existing;
  const uid = randomUUID();
  await save(dir, sessionFile(uid), current);
  return { uid, binding: current };
}

export function sessionLabel(session: LocalSession, current = false) {
  const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
  const b = session.binding;
  return [clean(b.title || '未命名会话'), b.provider, b.updatedAt?.slice(0, 16).replace('T', ' ') || '时间未知',
    b.provider === 'codex' ? '支持历史回显' : '仅续接上下文，不回显历史',
    ...(session.legacy ? ['旧版共享绑定，可能含渠道上下文；选中后导入'] : []), ...(current ? ['当前'] : [])].join(' · ');
}
