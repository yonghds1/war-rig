export function taskTimeoutMinutes(value: unknown = 0): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 1440) throw new Error('子任务时限须为 0 至 1440 分钟的整数（0 表示不限制）');
  return value;
}

// Deadline ownership stays with the host; tool-level timeouts remain Agent-owned.
export function taskDeadline(ms: number, warn: () => void) {
  const controller = new AbortController();
  const warning = setTimeout(warn, Math.max(0, ms - Math.min(300000, ms * .2)));
  const deadline = setTimeout(() => controller.abort(new Error('Task deadline exceeded')), ms);
  warning.unref(); deadline.unref();
  return { signal: controller.signal, close() { clearTimeout(warning); clearTimeout(deadline); } };
}
export function taskTimeoutLabel(minutes: number): string {
  return minutes === 0 ? '不限制（Rig 总时限）' : `${minutes} 分钟`;
}
export function taskEndReason(signal: AbortSignal): 'timed_out' | 'cancelled' | 'failed' | 'output_blocked' {
  if (!signal.aborted) return 'failed';
  if (signal.reason instanceof Error && signal.reason.message === 'Repeated unavailable reasoning placeholder') return 'output_blocked';
  return signal.reason instanceof Error && signal.reason.message === 'Task deadline exceeded' ? 'timed_out' : 'cancelled';
}
