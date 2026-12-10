const names: Record<string, string> = {
  status: '查询状态', dispatch: '派发子任务', task_append: '追加要求', stop: '请求停止',
  app_start: '启动应用', app_stop: '停止应用', app_register: '登记应用',
  code_clone: '拉取代码', sandbox_setup: '准备沙盒', remember: '保存工作区信息',
};

export function toolActivityLabel(action: string, state?: 'running' | 'returned' | 'failed') {
  const label = state ? Object.hasOwn(names, action) ? names[action] : action : action.replace(/^正在执行[:：]\s*/, '执行命令：');
  return state ? `${{running: '▶', returned: '✓', failed: '✗'}[state]} ${label} · ${{running: '调用中', returned: '已返回', failed: '调用失败'}[state]}` : label;
}

/** Compact the task card; the task browser retains the original activity and output. */
export function taskCardActivity(activities: readonly string[], limit = 4): string[] {
  const recent = activities.slice(-limit);
  return [
    ...(activities.length > recent.length ? [`… 更早的 ${activities.length - recent.length} 条活动见任务详情`] : []),
    ...recent.map(line => /^命令退出\([1-9]\d*\)/.test(line) ? `✗ ${line}` : toolActivityLabel(line)),
  ];
}
