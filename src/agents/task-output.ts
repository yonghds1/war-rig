const text = (value: unknown) => typeof value === 'string' ? value : '';
export function taskOutput(event: Record<string, unknown>): string[] {
  const item = event.item as Record<string, unknown> | undefined;
  if (item?.type === 'command_execution' && event.type === 'item.completed') {
    const code = item.exit_code;
    return [`${code === 0 ? '✓' : typeof code === 'number' ? '✗' : '·'} 命令结束${typeof code === 'number' ? ` (${code})` : ''}\n$ ${text(item.command)}\n${text(item.aggregated_output)}`];
  }
  if (item?.type === 'command_execution' && event.type === 'item.started') return [`› 执行中\n$ ${text(item.command)}`];
  const blocks = (event.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap(block => {
    if (event.type === 'assistant' && block?.type === 'text') return [text(block.text)];
    if (event.type === 'assistant' && block?.type === 'tool_use') {
      const target = text(block.input?.command) && block.name === 'Bash' ? `\n$ ${block.input.command}` : text(block.input?.file_path) ? ` · ${block.input.file_path}` : '';
      return [`› ${text(block.name)}${target}${block.id ? ` [${text(block.id)}]` : ''}`];
    }
    if (event.type === 'user' && block?.type === 'tool_result') {
      const output = Array.isArray(block.content) ? block.content.filter((part: {type?: string}) => part?.type === 'text').map((part: {text?: unknown}) => text(part.text)).join('\n') : text(block.content);
      return [`${block.is_error ? '✗' : '✓'} 工具结果 [${text(block.tool_use_id)}]\n${output}`];
    }
    return [];
  });
}

export function appendTaskOutput(current: string, entries: string[]): string {
  const combined = [current, ...entries.filter(Boolean).map(entry => entry.length > 6000 ? `${entry.slice(0, 1500)}\n… 已省略 ${entry.length - 6000} 字符 …\n${entry.slice(-4500)}` : entry)].filter(Boolean).join('\n');
  return combined.length > 24000 ? `… 更早记录已移出缓冲区 …\n${combined.slice(-23950)}` : combined;
}

/** A script report is evidence from tool output, not a Rig state transition. */
export function taskStageReport(event: Record<string, unknown>): string | undefined {
  const item = event.item as Record<string, unknown> | undefined;
  const outputs: string[] = [];
  if (event.type === 'item.completed' && item?.type === 'command_execution') outputs.push(text(item.aggregated_output));
  if (event.type === 'user') {
    const blocks = (event.message as { content?: unknown } | undefined)?.content;
    if (Array.isArray(blocks)) for (const block of blocks) {
      if (block?.type !== 'tool_result') continue;
      if (Array.isArray(block.content)) {
        for (const part of block.content) if (part?.type === 'text') outputs.push(text(part.text));
      } else outputs.push(text(block.content));
    }
  }
  let last: string | undefined;
  for (const output of outputs) for (const line of output.split(/\r?\n/)) {
    const match = /^\[build\] ([\w.-]{1,64}): (started|completed|failed)(?: \((\d{1,8}(?:\.\d{1,6})?)s\))?$/.exec(line.trim());
    if (match) last = `${match[1]}：${match[2] === 'started' ? '开始' : match[2] === 'completed' ? '完成' : '失败'}${match[3] ? `（${match[3]} 秒）` : ''}`;
  }
  return last;
}
