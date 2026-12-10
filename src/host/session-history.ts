import type { HistoryPage } from '../agents/session-history.js';

// Bound startup work while following provider cursors. No filesystem writes and
// no thread/resume or turn/start calls: displaying history cannot run an Agent.
export async function recentSessionHistory(read: (cursor?: string) => Promise<HistoryPage>, aborted: () => boolean): Promise<HistoryPage> {
  const messages: HistoryPage['messages'] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 5 && !aborted(); page++) {
    const result = await read(cursor);
    if (aborted()) return { messages: [] };
    messages.unshift(...result.messages);
    cursor = result.nextCursor;
    if (!cursor) return { messages };
    if (seen.has(cursor)) throw new Error('Codex 历史游标重复，已停止读取');
    seen.add(cursor);
  }
  return { messages, ...(cursor ? { nextCursor: cursor } : {}) };
}
