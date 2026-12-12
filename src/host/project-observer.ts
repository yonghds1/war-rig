import { readProjectSnapshot, type ProjectSnapshot } from '../sandbox/project-status.js';
import type { Workspace } from '../sandbox/types.js';

export class ProjectObserver {
  private pending = new Map<string, Promise<void>>();
  private last = new Map<string, ProjectSnapshot>();
  private closed = false;
  constructor(private emit: (workspace: string, snapshot: ProjectSnapshot) => void, private query = readProjectSnapshot) {}
  refresh(ws: Workspace): Promise<void> {
    if (this.closed) return Promise.resolve();
    const existing = this.pending.get(ws.name);
    if (existing) return existing;
    const task = this.query(ws).then(snapshot => {
      if (snapshot.availability === 'error' && this.last.has(ws.name)) snapshot = this.last.get(ws.name)!;
      this.last.set(ws.name, snapshot);
      if (!this.closed) this.emit(ws.name, snapshot);
    }).finally(() => this.pending.delete(ws.name));
    this.pending.set(ws.name, task);
    return task;
  }
  close() { this.closed = true; }
}
