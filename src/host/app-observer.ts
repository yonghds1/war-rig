import { readAppSnapshot, type AppSnapshot } from '../sandbox/app-status.js';
import type { Workspace } from '../sandbox/types.js';

export class AppObserver {
  private pending = new Map<string, Promise<void>>();
  private last = new Map<string, AppSnapshot>();
  private closed = false;
  constructor(private emit: (workspace: string, snapshot: AppSnapshot) => void, private query = readAppSnapshot) {}
  refresh(ws: Workspace): Promise<void> {
    if (this.closed) return Promise.resolve();
    const existing = this.pending.get(ws.name);
    if (existing) return existing;
    const task = this.query(ws).then(snapshot => {
      const previous = this.last.get(ws.name);
      if (snapshot.availability === 'error' || snapshot.availability === 'stopped') snapshot = { ...snapshot, observation: previous?.observation };
      this.last.set(ws.name, snapshot);
      if (!this.closed) this.emit(ws.name, snapshot);
    }).finally(() => this.pending.delete(ws.name));
    this.pending.set(ws.name, task);
    return task;
  }
  close() { this.closed = true; }
}
