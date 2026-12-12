import type { TaskSnapshot } from './task-tracking.js';
import type { AppSnapshot } from '../sandbox/app-status.js';
import type { ProjectSnapshot } from '../sandbox/project-status.js';
import type { LocalTurnTarget, LocalTurnState } from '../runtime/local-turns.js';
export type SessionKey = {
  sessionId: string;
  workspace: string;
  chat: string;
  channelId?: string;
};

export type OperationEvent = {
  kind: 'operation.state';
  operationId: string;
  operation: 'app.start';
  workspace: string;
} & (
  | { status: 'running'; phase: 'starting' | 'health'; text: string }
  | { status: 'succeeded'; text: string; preview: string[] }
  | { status: 'failed'; phase: 'starting' | 'health'; text: string; detail: string }
);

// 宿主只发布事实，不决定展示方式；渲染由 UI 适配器负责。
export type HostEvent =
  | OperationEvent
  | { kind: 'main.model'; workspace: string; chat: string; provider: string; model?: string; source: 'requested' | 'reported' }
  | { kind: 'app.snapshot'; workspace: string; snapshot: AppSnapshot }
  | { kind: 'project.snapshot'; workspace: string; snapshot: ProjectSnapshot }
  | ({ kind: 'local.turn'; state: LocalTurnState } & LocalTurnTarget)
  | { kind: 'workspace.changed'; workspace: string }
  | ({ kind: 'task.state' } & TaskSnapshot)
  | { kind: 'tool.activity'; session: SessionKey; id: string; tool: string; state: 'running' | 'returned' | 'failed' }
  | { kind: 'reasoning.summary'; session: SessionKey; itemId: string; index: number; delta: string }
  | { kind: 'reply'; session: SessionKey; type: 'delta' | 'complete' | 'abort'; text: string; delta?: string; revision: number }
  | { kind: 'agent.message'; chat: string; text: string; images?: string[]; channelId?: string; suppressDisplay?: boolean }
  | { kind: 'progress'; text: string; scope?: 'sandbox' | 'app' | 'task' | 'plan'; taskId?: string; workspace?: string }
  | { kind: 'task.notice'; chat: string; text: string; channelId?: string }
  | { kind: 'channel.notice'; channelId: string; detail: string }
  | { kind: 'channel.state'; channelId: string; state: 'ready' | 'offline' | 'error'; detail?: string }
  | { kind: 'log'; text: string; taskId?: string };

export type HostListener = (event: HostEvent) => void;

export class HostEventBus {
  private listeners = new Set<HostListener>();

  subscribe(listener: HostListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  emit(event: HostEvent): void {
    for (const listener of this.listeners) {
      // 单个订阅者异常不能影响发布方或其他订阅者。
      try { listener(event); } catch { /* ignore */ }
    }
  }
}
