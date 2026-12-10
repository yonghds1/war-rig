// A read-only projection of provider-owned history, never a second transcript store.
export type HistoryMessage = { role: 'user' | 'assistant'; text: string; state?: 'interrupted' | 'failed' };
export type HistoryPage = { messages: HistoryMessage[]; nextCursor?: string };

function userText(text: string) {
  // Older Rig turns placed host instructions and user input in one text item.
  // Strip only the known envelope; never guess boundaries in arbitrary messages.
  const marker = '。用户或运行事件如下：\n';
  const index = text.indexOf(marker);
  return text.startsWith('你是工作区 ') && index >= 0 ? text.slice(index + marker.length) : text;
}

export function codexHistoryPage(result: Record<string, unknown>): HistoryPage {
  if (!Array.isArray(result.data)) throw new Error('Codex 未返回历史轮次');
  if (result.nextCursor != null && typeof result.nextCursor !== 'string') throw new Error('Codex 历史游标格式无效');
  const messages: HistoryMessage[] = [];
  for (const turn of result.data.slice().reverse()) {
    if (!turn || !Array.isArray(turn.items)) continue;
    for (const item of turn.items) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'userMessage' && Array.isArray(item.content)) {
        const text = item.content.flatMap((part: Record<string, unknown>) => {
          if (!part || typeof part !== 'object') return [];
          if (part.type === 'text' && typeof part.text === 'string') return [userText(part.text)];
          if (part.type === 'image' || part.type === 'localImage') return ['[历史图片]'];
          if (part.type === 'audio' || part.type === 'localAudio') return ['[历史音频]'];
          return [];
        }).join('\n');
        if (text.trim()) messages.push({ role: 'user', text });
      } else if (item.type === 'agentMessage' && item.phase !== 'commentary' && typeof item.text === 'string' && item.text.trim()) {
        messages.push({ role: 'assistant', text: item.text,
          ...(turn.status === 'interrupted' || turn.status === 'failed' ? { state: turn.status } : {}) });
      }
    }
  }
  return { messages, ...(result.nextCursor ? { nextCursor: result.nextCursor as string } : {}) };
}
