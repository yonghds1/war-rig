import { agentDisplayName } from '../agents/identity.js';
export type TaskSnapshot = {
  workspace: string; taskId: string; status: string; summary?: string; role?: string; agent?: string;
  timeoutMinutes?: number; deadlineAt?: number; providerSessionId?: string;
  requestedModel?: string; reportedModel?: string;
  attempt?: number;
  inputs?: { id: string; text: string; state: string }[];
  output?: string;
  stageReport?: { text: string; receivedAt: number };
  recentActivities?: string[];
  acceptedAt?: string; startedAt?: number; lastEventAt?: number; activity?: string; detail?: string;
};
export const taskRunning = (status: string) => ['queued', 'preparing', 'running', 'finishing', 'stopping'].includes(status);
export const taskStatus = (status: string) => ({ stopping: '正在停止', stop_unconfirmed: '停止未确认', queued: '排队中', paused: '已暂停', preparing: '准备环境', running: '执行中', finishing: '收尾中', completed: '执行器已结束（未验收）', failed: '失败', stopped: '已停止', cancelled: '用户已停止', timed_out: '执行超时', blocked: '受阻' }[status] ?? status);
export const duration = (ms: number) => { const seconds = Math.max(0, Math.floor(ms / 1000)); return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`; };

// Event projection only: no scheduling, process control or business inference.
export class TaskTracking {
  private tasks = new Map<string, TaskSnapshot>();
  update(event: TaskSnapshot): TaskSnapshot {
    const key = JSON.stringify([event.workspace, event.taskId]);
    const old = this.tasks.get(key);
    if (old?.attempt !== undefined && (event.attempt ?? old.attempt) < old.attempt) return old;
    const newAttempt = (event.attempt ?? 0) > (old?.attempt ?? 0);
    if (!newAttempt && old && old.status !== 'paused' && !taskRunning(old.status) && taskRunning(event.status)) return old;
    const next = { ...old, ...event };
    if (event.activity && event.activity !== old?.activity) {
      next.recentActivities = [...(old?.recentActivities ?? []), event.activity.replace(/^正在执行[:：]\s*/, '执行命令：')].slice(-20);
    }
    this.tasks.set(key, next);
    if (this.tasks.size > 100) {
      const expired = [...this.tasks].find(([, task]) => !taskRunning(task.status));
      if (expired) this.tasks.delete(expired[0]);
    }
    return next;
  }
  list(workspace: string) { return [...this.tasks.values()].filter(t => t.workspace === workspace); }
  active(workspace: string) { return [...this.tasks.values()].filter(t => t.workspace === workspace && taskRunning(t.status)); }
  latest(workspace: string) { return [...this.tasks.values()].filter(t => t.workspace === workspace).at(-1); }
  line(workspace: string, now = Date.now()) {
    const tasks = this.active(workspace), task = tasks.at(-1);
    if (!task) return '';
    const age = task.lastEventAt ? ` · 最近事件 ${duration(now - task.lastEventAt)}前` : '';
    return `子任务 ${task.taskId} · ${taskStatus(task.status)}${task.startedAt ? ` · ${duration(now - task.startedAt)}` : ''}${age}${tasks.length > 1 ? ` · 共 ${tasks.length} 个` : ''}`;
  }
}

// Backend reports take precedence; a requested model is never a confirmation.
export function taskModelLabel(task: Pick<TaskSnapshot, 'agent' | 'requestedModel' | 'reportedModel'>): string {
  return `${agentDisplayName(task.agent ?? 'agent')} ${task.reportedModel ?? (task.requestedModel ? `${task.requestedModel}（请求，未报告）` : '未报告')}`;
}
