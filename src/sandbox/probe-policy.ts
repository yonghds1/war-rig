export function probeBudgetSeconds(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(300, Math.max(10, Math.round(value))) : 60;
}

export function modelProbeFailure(message: string, timedOut: boolean) {
  if (/unauthorized|\b401\b|not logged in|missing.*api.key|authentication required/i.test(message)) return 'auth';
  return timedOut ? 'timeout' : 'other';
}

export function recentProbe(timestamp?: number, now = Date.now()) {
  return timestamp !== undefined && timestamp <= now && now - timestamp < 15 * 60_000;
}
