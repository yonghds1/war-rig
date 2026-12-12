import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { home, read, save } from './config.js';
import type { Provider } from '../agents/runtime.js';

export type TaskRecord = {
  id: string; workspace: string; agent: Provider; acceptedAt: string;
  timeoutMinutes?: number; deadlineAt?: number; providerSessionId?: string;
  requestedModel?: string; reportedModel?: string;
  summary?: string; role?: string; startedAt?: number; lastEventAt?: number;
  attempt?: number;
  inputs?: { id: string; text: string; state: string }[];
  parentTaskId?: string;
  localSession?: string; status: string; updatedAt: string; result?: string; refresh?: string;
};
const dir = () => join(home, 'tasks');
const filename = (id: string) => {
  if (!/^[a-f0-9]{8}(?:(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?$/.test(id)) throw new Error('无效的任务编号');
  return `${id}.json`;
};
export const writeTask = (task: TaskRecord) => save(dir(), filename(task.id), task);
export async function taskHistory(id: string) {
  const task = await read<TaskRecord | null>(join(dir(), filename(id)), null);
  if (!task) throw new Error('未找到任务记录');
  if (['queued', 'preparing', 'running', 'finishing'].includes(task.status)) {
    return { ...task, status: 'unknown', lastRecordedStatus: task.status, note: '仅有非终态记录；请在原 Rig 会话查看实时状态。Rig 不会自动重跑任务。' };
  }
  return task;
}

export async function sessionTasks(workspace: string, session: string) {
  const files = await readdir(dir()).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const tasks = [];
  for (const file of files) {
    if (!/^[a-f0-9-]+\.json$/.test(file)) continue;
    const task = await read<TaskRecord | null>(join(dir(), file), null);
    if (task?.workspace === workspace && task.localSession === session) tasks.push(task);
  }
  return tasks.sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt));
}
