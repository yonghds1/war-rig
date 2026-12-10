import { readAppSnapshot, appSnapshotFields } from '../sandbox/app-status.js';
import { config } from '../core/config.js';
import { gitIdentityStatus } from '../sandbox/git-identity.js';
import type { Runtime } from '../runtime/index.js';
import { active, app, previewUrls, workspaceProgress, type Workspace } from '../sandbox/index.js';

// `/status` 的只读汇总：供 Console 打印，也供 TUI 状态栏订阅。
export async function readStatusFields(ws: Workspace, runtime: Runtime, previewPort: number): Promise<[string, string][]> {
  const wp = await workspaceProgress(ws);
  const spec = await active(ws).catch(() => undefined);
  const urls = spec?.app ? previewUrls(spec.app, previewPort) : [];
  const appHealth = spec?.app && wp.stage === 'ready'
    ? await app(ws, 'health').then(() => '就绪', () => '未就绪')
    : spec?.app ? '未启动' : '未登记';
  const previewFields = appSnapshotFields(await readAppSnapshot(ws));
  const exec = runtime.executionSummary(ws);
  const appTask = runtime.appSummary(ws);
  const fields: [string, string][] = [
    ['阶段', wp.stage], ['源码目录', wp.codeDirs.join(', ') || '无'],
    ['可派发', wp.readiness.agents.join(', ') || '无'], ['应用', appHealth],
  ];
  const sandboxState = { ready: '运行中 · Agent 已核验', unverified: '运行中 · Agent 未通过当前核验', not_running: '未运行', docker_unavailable: '无法查询 Docker', environment_stale: '运行中 · 环境配置已过期' }[wp.readiness.state];
  fields.push(['沙盒', sandboxState], ['Git 身份', await gitIdentityStatus(ws, await config())]);
  const diagnostic = wp.readiness.diagnostic ?? wp.readiness.reason;
  if (diagnostic) fields.push(['核验说明', diagnostic]);
  fields.push(...previewFields);
  if (urls.length) fields.push(['预览', urls.join(' ')]);
  if (appTask && appTask.status !== 'ready') fields.push(['应用启动', `${appTask.status}(${appTask.elapsedSeconds}s)${appTask.stage ? ` · ${appTask.stage}` : ''}`]);
  if (exec) fields.push(['任务', `${exec.id}(${exec.status}${exec.elapsedSeconds !== undefined ? `, ${exec.elapsedSeconds}s` : ''})${exec.currentStep ? ` · ${exec.currentStep}` : ''}`]);
  return fields;
}
