export type LocalTurnState = 'queued' | 'running' | 'cancelling' | 'completed' | 'cancelled' | 'failed';
export type LocalTurnTarget = { workspace: string; localSession: string; chat: string; submissionId: string };
export class TurnCancellationUnconfirmed extends Error {}
type Entry = { target: LocalTurnTarget; controller: AbortController; done: Promise<void>; finish: () => void; state: LocalTurnState; error?: Error };
export class LocalTurns {
  private entries = new Map<string, Entry>();
  private ended = new Map<string, Entry>();
  constructor(private emit: (target: LocalTurnTarget, state: LocalTurnState) => void) {}
  private key(t: LocalTurnTarget) { return JSON.stringify([t.workspace, t.localSession, t.chat, t.submissionId]); }
  register(target: LocalTurnTarget) {
    const existing = this.entries.get(this.key(target)) ?? this.ended.get(this.key(target));
    if (existing) return existing;
    let finish!: () => void;
    const done = new Promise<void>(r => { finish = r; });
    const entry = { target, controller: new AbortController(), done, finish, state: 'queued' as LocalTurnState, error: undefined as Error | undefined };
    this.entries.set(this.key(target), entry);
    this.emit(target, 'queued');
    return entry;
  }
  state(target: LocalTurnTarget, state: LocalTurnState) { const e = this.entries.get(this.key(target)); if (e) { e.state = state; this.emit(target, state); } }
  finish(target: LocalTurnTarget, state: LocalTurnState, error?: Error) {
    const key = this.key(target), e = this.entries.get(key);
    if (!e) return;
    e.error = error; e.state = state; this.entries.delete(key); this.ended.set(key, e); if (this.ended.size > 100) this.ended.delete(this.ended.keys().next().value!); this.emit(target, state); e.finish();
  }
  cancelCurrent(scope: Omit<LocalTurnTarget, 'submissionId'>) {
    const entries = [...this.entries.values()].filter(e => e.target.workspace === scope.workspace && e.target.chat === scope.chat && e.target.localSession === scope.localSession);
    const entry = entries.find(e => e.state === 'running' || e.state === 'cancelling') ?? entries[0];
    return entry ? this.cancel(entry.target) : Promise.resolve(false);
  }
  async cancel(target: LocalTurnTarget) {
    const e = this.entries.get(this.key(target));
    if (!e) { const error = this.ended.get(this.key(target))?.error; if (error) throw error; return false; }
    if (!e.controller.signal.aborted) { const queued = e.state === 'queued'; e.state = 'cancelling'; this.emit(target, 'cancelling'); e.controller.abort(); if (queued) this.finish(target, 'cancelled'); }
    await e.done;
    if (e.error) throw e.error;
    return true;
  }
}
