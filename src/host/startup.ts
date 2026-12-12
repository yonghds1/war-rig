import type { Runtime } from '../runtime/index.js';
import { activate, workspaceProgress, type Workspace } from '../sandbox/index.js';

export const EMPTY_CODE_HINT = '当前工作区尚未包含项目源码（缺少 code/ 或 code/ 为空）。请直接发送 Git 仓库地址（可附带分支名）让我下载到 code/，或自行将源码放入 code/ 后再配置沙盒';

export type StartupDeps = {
  ws: Workspace;
  runtime: Runtime;
  // 阶段进度：调用方负责加 `[沙盒]` 前缀与日志记录。
  progress: (text: string) => void;
  // 非状态栏提示（如缺少源码引导），在 TUI 中进入主时间线而非覆盖右侧沙盒状态。
  notice?: (text: string) => void;
  // 启动内部细节（Docker 构建等），保持与重构前一致的 `[沙盒]` 输出。
  detail: (text: string) => void;
  failure: (diagnostic: string) => void;
  aborted: () => boolean;
};

// 启动阶段只驱动 Runtime 准备流程，展示交给调用方，便于 Console/TUI 复用。
export function runStartup(deps: StartupDeps): Promise<void> {
  const { ws, runtime, progress, notice = progress, detail, failure, aborted } = deps;
  let lastStage = '';

  const report = (text: string) => { lastStage = text; progress(text); };

  return (async () => {
    const wp = await workspaceProgress(ws);
    if (aborted()) return;
    if (wp.stage === 'need_code' && !wp.hasActiveSandbox) { notice(EMPTY_CODE_HINT); return; }
    if (wp.stage === 'need_sandbox_draft') {
      report(`已有源码（${wp.codeDirs.join(', ')}），正在自动分析并生成沙盒配置`);
      await runtime.planSandbox(ws, 'local', false, true);
      if (aborted()) return;
    } else if (wp.stage === 'draft_pending_activate') {
      await activate(ws);
      report('已自动启用沙盒草稿（.rig/sandbox/Dockerfile）');
    }
    await runtime.startup(ws, report, detail);
  })().catch(error => {
    if (aborted()) return;
    const text = error instanceof Error ? error.message.split('\n')[0] : '未知错误';
    failure(`沙盒准备失败${lastStage ? `（${lastStage}）` : ''}。仍可对话，开发未开放。 ${text}`);
  });
}
