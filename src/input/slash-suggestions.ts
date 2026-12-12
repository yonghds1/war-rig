const commands = [
  ['/model', '切换 Agent / 模型'],
  ['/resume', '恢复本地会话'],
  ['/status', '查看当前状态'],
  ['/workspace', '切换工作区（填写名称）'],
  ['/ws', '切换工作区的简写'],
  ['/image', '附带图片（填写路径）'],
  ['/help', '查看帮助'],
  ['/tasks', '查看和操作子任务'],
] as const;

export function slashSuggestions(draft: string, cursor: number) {
  if (cursor !== draft.length || !/^\/[a-z]*$/u.test(draft)) return [];
  return commands.filter(([command]) => command.startsWith(draft));
}
