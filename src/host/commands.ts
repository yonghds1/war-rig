import type { ReplyCapability } from '../sdk/channel.js';
import type { IncomingAttachment } from '../core/attachments.js';
import { interpret, runHostCommand } from '../input/router.js';
import { readStatusFields } from './status.js';
import type { Runtime } from '../runtime/index.js';
import type { TurnTracker } from './lifecycle.js';

export const HELP_TEXT = '快捷命令：/status 查看当前环境进度 | /model 切换 Codex 模型 | /resume [会话编号] 恢复本地会话 | /workspace <名> 切换工作区 | /image <路径> 附带图片 | !<命令> 执行宿主机命令 | 直接发送自然语言对话';

export type SubmitFn = (chat: string, text: string, id?: string, attachments?: IncomingAttachment[], channelId?: string, reply?: ReplyCapability) => void;

export type InputHandlerDeps = {
  runtime: Runtime;
  previewPort: (workspace: string) => number;
  localChat: string;
  staged: IncomingAttachment[];
  tracker: TurnTracker;
  print: (text: string) => void;
  showStatus?: (fields: [string, string][], workspace: string) => void;
  submit: SubmitFn;
  model?: (id?: string) => Promise<void>;
  resume?: (id?: string) => Promise<void>;
  aborted: () => boolean;
  // 取消信号：退出 Rig 时终止宿主机命令。
  signal: AbortSignal;
  afterPrompt: () => void;
};

// 把一行输入转化为提交、宿主机命令或只读查询；start.ts 只做装配。
export function createInputHandler(deps: InputHandlerDeps) {
  return (raw: string) => {
    const task = (async () => {
      const parsed = await interpret(raw, deps.staged);
      if (!parsed) return;
      if (parsed.kind === 'error') { deps.print(parsed.message); return; }
      if (parsed.kind === 'text') {
        deps.submit(deps.localChat, parsed.text, undefined, parsed.attachments);
        return;
      }
      if (parsed.kind !== 'command') return;
      const intent = parsed.intent;
      if (intent.kind === 'model') {
        if (deps.model) await deps.model(intent.id); else deps.print('当前入口不支持模型切换');
        return;
      }
      if (intent.kind === 'resume') {
        if (intent.error) deps.print(intent.error);
        else if (deps.resume) await deps.resume(intent.id);
        else deps.print('当前入口不支持恢复会话，请使用 rig resume');
        return;
      }
      if (intent.kind === 'host-command') {
        const result = await runHostCommand(intent.command, deps.runtime.currentWorkspace().root, AbortSignal.any([deps.signal, AbortSignal.timeout(90_000)]));
        if (result.output) deps.print(result.output);
        if (result.code !== 0) deps.print(`[命令退出 ${result.signal ?? result.code ?? 'signal'}]`);
        return;
      }
      if (intent.kind === 'help') { deps.print(HELP_TEXT); return; }
      if (intent.kind === 'status') {
        const ws = deps.runtime.currentWorkspace();
        try {
          const fields = await readStatusFields(ws, deps.runtime, deps.previewPort(ws.name));
          if (deps.showStatus) deps.showStatus(fields, ws.name);
          else deps.print(`[状态] ${fields.map(([label, value]) => `${label}=${value}`).join(' | ')}`);
        } catch (error) {
          deps.print(`[状态] 查询失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    })().catch(error => {
      deps.print(`输入处理失败：${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => deps.afterPrompt());
    deps.tracker.track(task);
  };
}
