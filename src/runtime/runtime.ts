import { claimTaskInputs, settleTaskInputs } from './task-inputs.js';
import { appendTaskOutput, taskOutput, taskStageReport } from '../agents/task-output.js';
import { UnavailableReasoningCircuit } from '../agents/output-circuit.js';
import { readAuthorizedSource, sourceAccessRoots } from './source-access.js';
import { saveLocalModelPreference, type LocalModelPreference } from '../core/local-model-preference.js';
import { taskTimeoutMinutes, taskTimeoutLabel, taskDeadline, taskEndReason } from './task-deadline.js';
import { LocalTurns, TurnCancellationUnconfirmed, type LocalTurnTarget } from './local-turns.js';
import { sessionFile as bindingFile, validSession, type SessionBinding } from '../core/sessions.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, stat, unlink } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppServerUnavailableError, CodexAppServerSession } from '../agents/codex-app-server.js';
import { agentProgress, agentText, runAgent, type Provider } from '../agents/runtime.js';
import type { ChannelMessage as Message } from '../channels/types.js';
import { stageAttachments, type StoredAttachment } from '../core/attachments.js';
import { updateModelLane, effectivePreviewPort, getChannelConfig, home, read, save, workspace, type Config } from '../core/config.js';
import { anySignal } from '../core/signal.js';
import { defaultModelOptions, modelOptions, resolveRoles, validateModelName } from '../core/roles.js';
import { writeTask } from '../core/tasks.js';
import { getPlugin, resolveWorkspacePlugins } from '../plugins/index.js';
import { loadExternalPlugins } from '../plugins/loader.js';
import {
  activate,
  active,
  agentLaunch,
  app,
  type AppPort,
  checkAgents,
  cloneCodeRepo,
  confined,
  container,
  execute,
  inspectCodeDir,
  prepare,
  previewUrls,
  readDraft,
  refresh,
  registerApplication,
  running,
  sandboxReadiness,
  stateDir,
  verifiedAgents,
  workspaceProgress,
  type Workspace,
} from '../sandbox/index.js';
import type { HostEventBus } from '../host/events.js';
import { startMcpServer } from './mcp-server.js';
import { APP_PREVIEW_POLICY } from './app-preview.js';
import { createSandboxPlanningTools, SANDBOX_PLAN_PROMPT } from './sandbox-tools.js';
import type { ReplyCapability } from '../sdk/channel.js';
import { TurnReply } from './reply.js';
import type { Execution, ReplyObserver, Send, Tool } from './types.js';

function executorBlocked(text: string) {
  return /bwrap:[^\n]*(?:permission|namespace)|No permissions to create a new namespace/i.test(text);
}

export class Runtime {
  private current?: string;
  private greeted = false;
  private setup?: Promise<void>;
  private startupFailed?: string;
  private readonly notReady = '沙盒正在准备，只能与主 Agent 对话；开发请求未受理、未排队、未执行，请就绪后重新提出';
  private attachments = new Map<string, Map<string, StoredAttachment>>();
  private readonly background = new Map<string, Promise<void>>();
  private readonly executions = new Map<string, Execution>();
  private execution?: Execution;
  private readonly workspaceExecutions = new Map<string, Execution>();
  private readonly executionRoots = new Map<string, string>();
  private appStates = new Map<string, { status: 'starting' | 'ready' | 'failed'; stage?: string; detail?: string; preview?: string[]; startedAt: number; promise?: Promise<void> }>();
  private mainModelChoices = new Map<string, string | null>();
  private localAgents = new Map<string, Provider>();
  private localScopes = new Map<string, string>();
  private localScope(workspace = this.currentWorkspace().name) { return this.localScopes?.get(workspace) ?? this.localSession; }
  currentLocalSession() { return this.localScope(); }
  private modelScope() { return JSON.stringify([this.currentWorkspace().name, this.localScope()]); }
  restoreMainIdentity(binding: SessionBinding) {
    if (this.turns.size) throw new Error('主回合执行中不能恢复身份');
    this.localAgents.set(this.currentWorkspace().name, binding.provider);
    this.mainModelChoices.set(this.modelScope(), binding.model ?? null);
  }
  mainAgentChoices(): Provider[] { return [...new Set([this.mainProvider(), ...(this.config.mainVerified ?? [])])]; }
  restoreMainPreference(choice: LocalModelPreference) {
    const ws = this.currentWorkspace().name;
    this.localScopes.set(ws, choice.uid);
    this.localAgents.set(ws, choice.provider);
    this.mainModelChoices.set(this.modelScope(), choice.model);
  }
  resetMainPreference() {
    if (this.busy()) throw new Error('请等待当前操作结束后恢复默认');
    const ws = this.currentWorkspace();
    saveLocalModelPreference(stateDir(ws), null);
    this.mainModelChoices.delete(this.modelScope());
    if (this.mainProvider() !== (this.config.lanes?.main?.provider ?? this.config.roleModels?.main?.provider ?? this.config.main)) this.localScopes.set(ws.name, randomUUID());
    this.localAgents.delete(ws.name);
  }
  selectMainAgentModel(provider: Provider, model: string | null, remember = false) {
    if (this.turns.size) throw new Error('请等待当前主回合结束后切换');
    if (!this.mainAgentChoices().includes(provider)) throw new Error('此 Agent 尚未通过 rig init 验证');
    const validated = model === null ? null : validateModelName(model);
    const ws = this.currentWorkspace().name;
    const changed = provider !== this.mainProvider();
    if (changed && this.busy()) throw new Error('请等待当前任务及操作结束后切换 Agent');
    const uid = changed ? randomUUID() : this.localScope(ws);
    if (remember) saveLocalModelPreference(stateDir(this.currentWorkspace()), { provider, model: validated, uid });
    if (changed) { this.localScopes.set(ws, uid); this.localAgents.set(ws, provider); }
    this.mainModelChoices.set(this.modelScope(), validated);
    return changed;
  }
  mainProvider(): Provider {
    const provider = this.localAgents?.get(this.currentWorkspace().name) ?? this.config.lanes?.main?.provider ?? this.config.roleModels?.main?.provider ?? this.config.main;
    if (!provider) throw new Error('尚未配置主 Agent，请先运行 rig init');
    return provider;
  }
  selectMainModel(model: string | null) {
    if (this.turns.size) throw new Error('请等待当前主回合结束后切换模型');
    this.mainModelChoices.set(this.modelScope(), model === null ? null : validateModelName(model));
  }
  async codexModels(forPicker = false) {
    if (!forPicker && this.mainProvider() !== 'codex') throw new Error('当前主 Agent 不是 Codex');
    if (process.env.RIG_DISABLE_APP_SERVER === '1') throw new Error('当前已禁用 Codex app-server，不能使用原生模型切换');
    const env = { ...process.env }; delete env.RIG_WECOM_SECRET;
    const reader = new CodexAppServerSession({ cwd: stateDir(this.currentWorkspace()), options: [], env });
    try { return await reader.listModels(); } finally { reader.close(); }
  }
  modelLane(lane: 'main' | 'child') { return this.config.lanes?.[lane]; }
  childAgentChoices() { return this.config.agents; }
  async saveModelLane(lane: 'main' | 'child', provider?: Provider, model?: string | null) {
    if (provider && !(lane === 'main' ? this.mainAgentChoices() : this.childAgentChoices()).includes(provider)) {
      throw new Error('该 Agent 未登记或验证');
    }
    const binding = provider ? { provider, model: model == null ? null : validateModelName(model) } : lane === 'child' && model === null ? null : undefined;
    const settings = await updateModelLane(lane, binding, this.config);
    Object.assign(this.config, settings);
  }
  configuredModels(provider: Provider): { alias: string; model: string }[] {
    return Object.entries(this.config.models?.[provider] ?? {}).map(([alias, model]) => ({ alias, model }));
  }
  selectCodexModel(model: string | null) {
    if (this.mainProvider() !== 'codex') throw new Error('当前主 Agent 不是 Codex');
    this.selectMainModel(model);
  }
  private persistentMain = new Map<string, {
    server: CodexAppServerSession;
    mcp: Awaited<ReturnType<typeof startMcpServer>>;
    setTools: (t: Record<string, Tool>) => void;
    model?: string;
    conf: string;
  }>();
  private localTurns = new LocalTurns((target, state) => this.publish({ kind: 'local.turn', ...target, state }));
  cancelCurrentLocalTurn(scope: Omit<LocalTurnTarget, 'submissionId'>) { return this.localTurns.cancelCurrent(scope); }
  cancelLocalTurn(target: LocalTurnTarget) { return this.localTurns.cancel(target); }
  private turns = new Map<string, Promise<void>>();
  private seen = new Set<string>();
  private closing = false;
  private signal = new AbortController();

  constructor(
    private config: Config,
    private send: Send,
    private record = (_event: string, _task?: string) => {},
    private taskNotice?: Send,
    private liveProgress?: (text: string) => void,
    private observeReply?: ReplyObserver,
    private bus?: HostEventBus,
    private localSession = 'local',
    private explicitResume = false,
  ) {
    if (!validSession(localSession)) throw new Error('无效的本地会话编号');
    this.current = config.current;
  }

  private publish(event: Parameters<HostEventBus['emit']>[0]) {
    this.bus?.emit(event);
  }

  // 同时驱动旧的 record 回调与总线日志事件，便于 Console 与未来 TUI 共用。
  private logEvent(text: string, task?: string) {
    this.publish({ kind: 'log', text, ...(task !== undefined ? { taskId: task } : {}) });
    this.record(text, task);
  }

  // 主 Agent 主动发言：发布事件后仍走原 send 通道。
  private async speak(chat: string, text: string, options?: { channelId?: string; images?: string[]; suppressDisplay?: boolean }) {
    this.publish({ kind: 'agent.message', chat, text, ...(options?.images ? { images: options.images } : {}), ...(options?.suppressDisplay ? { suppressDisplay: true } : {}) });
    await this.send(chat, text, options);
  }

  private async notice(chat: string, text: string, channelId?: string) {
    this.publish({ kind: 'task.notice', chat, text, ...(channelId ? { channelId } : {}) });
    await this.taskNotice?.(chat, text, channelId ? { channelId } : undefined);
  }

  private diagnostic(text: string) {
    if (this.bus) this.publish({ kind: 'progress', text });
    else console.error(text);
  }

  private progress(text: string, scope: 'sandbox' | 'app' | 'task' | 'plan' = 'sandbox', task?: string, log = task !== undefined) {
    if (log) this.logEvent(text, task);
    const ws = task ? this.executions.get(task)?.ws.name : undefined;
    this.publish({ kind: 'progress', text, scope, ...(task ? { taskId: task } : {}), ...(ws ? { workspace: ws } : {}) });
    this.liveProgress?.(text);
  }

  executionSummary(ws?: Workspace) {
    const e = ws ? this.workspaceExecutions.get(ws.name) : this.execution;
    if (!e || (ws && e.ws.name !== ws.name)) return;
    const elapsedSeconds = e.startedAt ? Math.round((Date.now() - e.startedAt) / 1000) : undefined;
    return {
      id: e.id,
      status: e.status,
      elapsedSeconds,
      currentStep: e.currentStep,
      recentSteps: e.recentSteps,
    };
  }

  appSummary(ws: Workspace): { status: string; stage?: string; detail?: string; preview?: string[]; elapsedSeconds?: number } | undefined {
    const state = this.appStates.get(ws.name);
    if (!state) return;
    return {
      status: state.status,
      ...(state.stage ? { stage: state.stage } : {}),
      ...(state.preview?.length ? { preview: state.preview } : {}),
      ...(state.detail ? { detail: state.detail } : {}),
      elapsedSeconds: Math.round((Date.now() - state.startedAt) / 1000),
    };
  }

  async startup(ws: Workspace, progress: (text: string) => void, detail = progress) {
    if (this.setup) return this.setup;
    this.startupFailed = undefined;
    const operation = (async () => {
      progress('正在检查沙盒配置');
      await active(ws);
      this.signal.signal.throwIfAborted();
      await prepare(ws, { phase: progress, detail, signal: this.signal.signal });
      this.signal.signal.throwIfAborted();
      progress('正在验证容器内的执行 Agent');
      const agents = await checkAgents(ws, this.config.agents, detail, this.signal.signal, { reuse: true });
      progress(`沙盒就绪，可派发 ${agents.join(', ')}（模型验证通过；工具执行可用 doctor --tools 单独检查）`);
    })();
    this.setup = operation;
    try { await operation; }
    catch (error) {
      this.startupFailed = error instanceof Error ? error.message.split('\n')[0] : String(error);
      throw error;
    }
    finally { if (this.setup === operation) this.setup = undefined; }
  }

  async connected(chat: string) {
    if (this.greeted) return;
    this.greeted = true;
    try { await this.inspectSandbox(workspace(this.config, this.current), chat); }
    catch (error) { this.greeted = false; throw error; }
  }

  private async inspectSandbox(ws: Workspace, chat: string, replace = false, channelId?: string) {
    if (this.setup) { await this.speak(chat, '沙盒正在准备，请稍候。', channelId ? { channelId } : undefined); return; }
    const spec = await active(ws).catch(error => {
      if (error instanceof Error && error.message.startsWith('请先执行')) return undefined;
      throw error;
    });
    if (spec && this.current !== ws.name) return;
    const up = await running(ws);
    if (this.current !== ws.name) return;
    if (spec && up && !replace && (await verifiedAgents(ws)).length) {
      const health = spec.app ? await app(ws, 'health').then(() => '应用就绪', () => '应用未就绪') : '未登记应用联调';
      await this.speak(chat, `[${ws.name}] 开发容器和执行 Agent 已就绪。${health}。`, channelId ? { channelId } : undefined);
      return;
    }
    let activeSpec = spec;
    if (!activeSpec && !replace && await readDraft(ws).then(() => true, () => false)) {
      await activate(ws);
      activeSpec = await active(ws).catch(() => undefined);
      await this.speak(chat, `[${ws.name}] 已自动启用沙盒草稿（.rig/sandbox/Dockerfile）。`, channelId ? { channelId } : undefined);
    }
    if (activeSpec && !replace) {
      if (this.background.size) {
        await this.speak(chat, '有执行正在进行，请稍后重新请求启动沙盒。', channelId ? { channelId } : undefined);
        return;
      }
      this.setup = this.applySandbox({ ws, chat, channelId }).catch(() => this.diagnostic('沙盒状态回报失败')).finally(() => { this.setup = undefined; });
      return;
    }
    const codeStatus = await inspectCodeDir(ws).catch(() => ({ exists: false, hasCode: false }));
    if (!activeSpec && !codeStatus.hasCode) {
      await this.speak(chat, `[${ws.name}] 当前工作区尚未包含项目源码（缺少 code/ 或 code/ 为空）。请直接发送 Git 仓库地址（可附带分支名）让我下载到 code/，或自行将源码放入 ${ws.root}/code/ 后再发送「初始化并启动沙盒」。`, channelId ? { channelId } : undefined);
      return;
    }
    if (replace) {
      if (this.background.size) {
        await this.speak(chat, '有执行正在进行，请稍后重新配置沙盒。', channelId ? { channelId } : undefined);
        return;
      }
      const hasOldContainer = await execute('docker', ['inspect', container(ws)], { timeout: 5000 }).then(() => true, () => false);
      if (hasOldContainer) {
        this.progress('检测到旧开发容器，正在停止并清理以便重新配置');
        await app(ws, 'stop').catch(() => {});
        await execute('docker', ['rm', '-f', container(ws)], { timeout: 15000 }).catch(() => {});
        await this.speak(chat, `[${ws.name}] 已清理旧开发容器，正在重新分析并生成沙盒配置（约需 1～2 分钟）...`, channelId ? { channelId } : undefined);
      } else {
        await this.speak(chat, `[${ws.name}] 正在分析项目并重新规划沙盒与联调配置（约需 1～2 分钟）...`, channelId ? { channelId } : undefined);
      }
    }
    await this.planSandbox(ws, chat, replace, false, channelId);
  }

  async planSandbox(ws: Workspace, chat: string, replace = false, local = false, channelId?: string) {
    if (!replace) {
      if (local && !this.bus) console.log('正在分析工作区并规划沙盒与联调配置...');
      else if (local) this.progress('正在分析工作区并规划沙盒与联调配置...', 'plan');
      else this.progress('正在分析项目并规划沙盒与联调配置（约需 1～2 分钟）');
    }
    await this.enqueue(ws, chat, SANDBOX_PLAN_PROMPT, replace ? 'replace' : 'create', local, [], undefined, channelId);
  }

  private async applySandbox(proposal: { ws: Workspace; chat: string; channelId?: string }) {
    const { ws, chat, channelId } = proposal;
    const report = (text: string) => { this.progress(text, 'sandbox', undefined, true); };
    try {
      await this.speak(chat, `[${ws.name}] 正在准备已启用的沙盒配置（正在构建/启动开发容器）。`, channelId ? { channelId } : undefined);
      await prepare(ws, { phase: report, detail: report, signal: this.signal.signal });
      const agents = await checkAgents(ws, this.config.agents, report, this.signal.signal, { reuse: true });
      await this.speak(chat, `[${ws.name}] 开发容器就绪，可派发 ${agents.join(', ')}。未启动应用服务。`, channelId ? { channelId } : undefined);
    } catch (error) {
      const detail = error instanceof Error ? error.message.split('\n')[0] : '未知错误';
      report(`沙盒准备失败：${detail}`);
      await this.speak(chat, `[${ws.name}] 沙盒准备失败。${detail}`, channelId ? { channelId } : undefined);
    }
  }

  async close() {
    this.closing = true;
    this.signal.abort();
    for (const task of this.executions.values()) {
      task.controller.abort();
      clearTimeout(task.timer);
    }
    for (const entry of this.persistentMain.values()) {
      entry.server.close();
      entry.mcp.close();
      await unlink(entry.conf).catch(() => {});
    }
    this.persistentMain.clear();
    await Promise.allSettled([...this.turns.values(), ...this.background.values(), this.setup]);
    await Promise.allSettled([...this.executions.values()].map(task => task.persistence));
  }

  stopTask(workspace: string, taskId: string) {
    const task = this.executions.get(taskId);
    if (!task || task.ws.name !== workspace || task.id !== taskId || !['queued', 'preparing', 'running', 'finishing', 'paused', 'stopping'].includes(task.status)) return false;
    if (task.status === 'paused') {
      task.status = 'cancelled';
      for (const input of task.inputs ?? []) if (['queued', 'delivering'].includes(input.state)) input.state = 'unprocessed';
      void this.publishTaskInputs(task).catch(() => this.logEvent('停止状态保存失败', task.id));
      this.executions.delete(taskId);
      return true;
    }
    task.stopRequested = true;
    task.pauseRequested = false;
    task.status = 'stopping';
    task.controller.abort();
    this.publish({ kind: 'task.state', workspace, taskId, status: task.status, attempt: task.attempt });
    return true;
  }

  async forceStopTask(workspace: string, taskId: string) {
    const task = this.executions.get(taskId);
    if (!task || task.ws.name !== workspace) throw new Error('未找到活动任务');
    this.stopTask(workspace, taskId);
    await this.terminateTaskProcess(task, true);
    if (this.background.has(taskId)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([this.background.get(taskId), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('进程终止请求已发送，任务仍在收尾；请查看状态')), 8000); })]); }
      finally { clearTimeout(timer); }
    }
    if (task.status === 'stop_unconfirmed') await this.terminateTaskProcess(task, true);
    if (task.status === 'stop_unconfirmed') {
      task.status = 'cancelled';
      await this.persistTask(task, task.agent as Provider);
      await this.publishTaskInputs(task);
      this.executions.delete(taskId);
      this.executionRoots.delete(taskId);
    }
    if (!['cancelled', 'stopped'].includes(task.status)) throw new Error('停止仍在收尾，请查看任务状态');
  }

  private async terminateTaskProcess(task: Execution, force = false) {
    if (!task.processStarted) return;
    if (!task.runId) throw new Error('缺少执行标识，无法确认进程归属');
    const file = `/rig-agent/execution-${task.runId}.pid`;
    // PID and start time must both match before signalling. Poll after KILL.
    const script = `touch "$1.stop" || exit 2
test -f "$1" || exit 0
read -r pid born < "$1"
case "$pid:$born" in *[!0-9:]*|:*) exit 2;; esac
[ "$pid" -gt 1 ] || exit 2
alive() { test -r "/proc/$pid/stat" || return 1; now=$(sed 's/.*) //' "/proc/$pid/stat" | awk '{print $20}'); [ "$now" = "$born" ] || return 1; }
if test -r "/proc/$pid/stat" && ! alive; then exit 4; fi
if /bin/kill -0 -- "-$pid" 2>/dev/null; then
  if [ "$2" != KILL ]; then /bin/kill -TERM -- "-$pid" 2>/dev/null || true; sleep 1; fi
  /bin/kill -KILL -- "-$pid" 2>/dev/null || true
fi
group_alive() {
  for stat in /proc/[0-9]*/stat; do
    fields=$(sed 's/.*) //' "$stat" 2>/dev/null) || continue
    set -- $fields
    [ "$3" = "$pid" ] && [ "$1" != Z ] && [ "$1" != X ] && return 0
  done
  return 1
}
n=0
while group_alive; do
  n=$((n+1)); [ "$n" -lt 20 ] || exit 3; sleep 0.1
done`;
    const result = await execute('docker', ['exec', task.processContainer ?? container(task.ws), 'sh', '-c', script, 'rig-stop', file, force ? 'KILL' : 'TERM'], { timeout: 5000 });
    return result;
  }

  interrupt() {
    this.execution?.controller.abort();
  }

  currentWorkspace(): Workspace {
    return workspace(this.config, this.current);
  }

  async receive(message: Message) {
    if (this.closing || this.seen.has(message.id)) return;
    this.seen.add(message.id);
    if (this.seen.size > 4096) this.seen.delete(this.seen.values().next().value!);
    const switchTo = /^\/(?:workspace|ws)\s+([a-z0-9-]+)$/u.exec(message.text.trim());
    if (switchTo) {
      this.current = workspace(this.config, switchTo[1]).name;
      this.publish({ kind: 'workspace.changed', workspace: this.current });
      await this.speak(message.chat, `当前工作区：${this.current}`, message.channelId ? { channelId: message.channelId } : undefined);
      return;
    }
    const ws = this.currentWorkspace();
    const text = message.text.trim();
    if (/^(重新配置沙盒|初始化并启动沙盒|启动沙盒)$/.test(text)) {
      this.startupFailed = undefined;
      await this.inspectSandbox(ws, message.chat, text === '重新配置沙盒', message.channelId);
      return;
    }
    const localTarget = !message.channelId ? { workspace: ws.name, localSession: this.localScope(ws.name), chat: message.chat, submissionId: message.id } : undefined;
    if (localTarget) this.localTurns.register(localTarget);
    let staged: StoredAttachment[];
    try { staged = await stageAttachments(ws, message.attachments); }
    catch (error) { if (localTarget) this.localTurns.finish(localTarget, 'failed'); throw error; }
    if (staged.length) {
      let store = this.attachments.get(ws.name);
      if (!store) {
        store = new Map();
        this.attachments.set(ws.name, store);
      }
      for (const item of staged) store.set(item.id, item);
    }
    const input = message.text.trim()
      ? message.text
      : staged.length
        ? (staged.every(item => item.kind === 'image') ? '请分析附带的图片。' : '请分析附带的附件内容。')
        : message.text;
    await this.enqueue(ws, message.chat, input, undefined, false, staged, message.reply, message.channelId, message.id, message.verifiedAudience);
  }

  private resolveAttachmentIds(ws: Workspace, raw: string | undefined): StoredAttachment[] {
    if (!raw?.trim()) return [];
    const store = this.attachments.get(ws.name);
    const ids = raw.split(/[,，\s]+/).map(id => id.trim()).filter(Boolean);
    return [...new Set(ids)].map(id => {
      const found = store?.get(id);
      if (!found) throw new Error(`未找到图片附件 ${id}`);
      return found;
    });
  }

  private enqueue(ws: Workspace, chat: string, input: string, planning?: 'create' | 'replace', local = false, images: StoredAttachment[] = [], reply?: ReplyCapability, channelId?: string, submissionId?: string, audience?: Message['verifiedAudience']) {
    if (this.closing) return Promise.resolve();
    const target = submissionId && !channelId && !planning ? { workspace: ws.name, localSession: this.localScope(ws.name), chat, submissionId } : undefined;
    const entry = target ? this.localTurns.register(target) : undefined;
    const preparingAtRequest = !!this.setup;
    const key = planning ? `${ws.name}/sandbox-setup` : ws.name;
    const turn = (this.turns.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
      try {
        if (this.closing || entry?.controller.signal.aborted) return;
        if (target) this.localTurns.state(target, 'running');
        await this.turn(ws, chat, input, false, planning, local, preparingAtRequest, images, reply, channelId, entry?.controller.signal, audience);
      } catch (error) {
        if (error instanceof TurnCancellationUnconfirmed && target) { this.localTurns.finish(target, 'failed', error); return; }
        if (!entry?.controller.signal.aborted) { if (target) this.localTurns.finish(target, 'failed'); throw error; }
      } finally {
        if (target) this.localTurns.finish(target, entry?.controller.signal.aborted ? 'cancelled' : 'completed');
      }
    });
    this.turns.set(key, turn);
    void turn.finally(() => { if (this.turns.get(key) === turn) this.turns.delete(key); }).catch(() => {});
    return turn;
  }

  async probe(ws: Workspace) {
    await this.turn(ws, '', '调用 Rig MCP 的 probe 工具完成初始化检测。', true);
  }

  private async turn(ws: Workspace, chat: string, input: string, probe = false, planning?: 'create' | 'replace', local = false, preparingAtRequest = false, images: StoredAttachment[] = [], replyCapability?: ReplyCapability, channelId?: string, cancelSignal?: AbortSignal, audience?: Message['verifiedAudience']) {
    const role = planning ? 'sandbox-setup' : 'main';
    const roleBinding = probe ? undefined : this.config.roleModels?.[role];
    const mainBinding = probe ? undefined : this.config.roleModels?.main;
    const lane = !probe && !planning && !channelId ? this.config.lanes?.main ?? undefined : undefined;
    const provider = !probe && !planning && !channelId ? this.mainProvider() : roleBinding?.provider ?? this.config.main;
    if (!provider) throw new Error('请先运行 rig init');
    const binding = roleBinding?.provider === provider ? roleBinding : (planning && mainBinding?.provider === provider ? mainBinding : undefined);
    const dir = probe ? ws.root : planning ? join(stateDir(ws), 'sandbox-setup') : stateDir(ws);
    const roles = probe ? new Map() : await resolveRoles(ws.root);
    const identity = roles.get(role);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // The old workspace-wide binding may contain mixed channel context.
    const scope = channelId ? createHash('sha256').update(JSON.stringify([
      channelId, getChannelConfig(this.config, channelId), chat,
    ])).digest('hex') : this.localScope(ws.name);
    const sessionFile = bindingFile(scope);
    const mainKey = JSON.stringify([ws.name, scope]);
    const session = probe || planning ? null : await read<SessionBinding | null>(join(dir, sessionFile), null);
    const roleDefaults = await read<Record<string, string>>(join(home, 'roles.json'), {});
    const roleOverrides = await read<Record<string, string>>(join(ws.root, '.rig', 'roles.json'), {});
    const routing = await read<unknown>(join(ws.root, '.rig', 'projects.json'), []);
    const memory = await read<unknown>(join(dir, 'memory.json'), {});
    const token = randomUUID();
    const connection = `${token}.json`;
    let sent = false;
    const route = channelId ? { channelId } : undefined;
    const speak = (text: string, options?: Parameters<Send>[2]) => { cancelSignal?.throwIfAborted(); return this.speak(chat, text, { ...options, ...route }); };
    const follow = (text: string) => this.enqueue(ws, chat, text, undefined, false, [], undefined, channelId);
    const replyContext = { id: token, workspace: ws.name, chat, ...(channelId ? { channelId } : {}) };
    const observer: ReplyObserver | undefined = probe || planning ? undefined : event => {
      this.publish({ kind: 'reply', session: { sessionId: event.id, workspace: event.workspace, chat: event.chat, ...(event.channelId ? { channelId: event.channelId } : {}) }, type: event.type, text: event.text, ...(event.delta !== undefined ? { delta: event.delta } : {}), revision: event.revision });
      return this.observeReply ? this.observeReply(event) : false;
    };
    const turnReply = new TurnReply(
      probe || planning ? undefined : replyCapability,
      observer,
      replyContext,
      `[${ws.name}] `,
    );
    const target = () => this.workspaceExecutions.get(ws.name);
    const available = probe || preparingAtRequest || this.setup ? [] : await verifiedAgents(ws);
    const wp = probe || planning ? undefined : await workspaceProgress(ws).catch(() => undefined);
    const hasConfiguredSandbox = !probe && !planning && !preparingAtRequest && !this.setup && !available.length
      && this.config.agents.length > 0 && (wp ? wp.hasActiveSandbox : await active(ws).then(() => true, () => false));
    const requireReady = () => {
      cancelSignal?.throwIfAborted();
      if (this.closing) throw new Error('Rig 正在关闭；请求未受理');
      if (preparingAtRequest || this.setup) throw new Error(this.notReady);
    };
    let called = false;
    const timeoutMs = probe ? 45_000 : planning ? 300_000 : 180_000;
    const timeoutController = new AbortController();
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutPaused = 0;
    const resetTimeout = () => {
      clearTimeout(timeoutTimer);
      if (timeoutPaused > 0) return;
      timeoutTimer = setTimeout(() => timeoutController.abort(), timeoutMs);
      timeoutTimer.unref?.();
    };
    const pauseTimeout = () => { timeoutPaused++; clearTimeout(timeoutTimer); };
    const resumeTimeout = () => { timeoutPaused = Math.max(0, timeoutPaused - 1); resetTimeout(); };
    resetTimeout();
    const tools: Record<string, Tool> = probe ? {
      probe: { description: '验证 Rig MCP 连通性', fields: [], call: () => { called = true; return 'RIG_OK'; } },
    } : planning ? createSandboxPlanningTools({
      ws,
      chat,
      local,
      agents: this.config.agents,
      isCurrent: () => this.current === ws.name,
      isSent: () => sent,
      markSent: () => { sent = true; },
      send: (_chat, text, options) => this.send(chat, text, { ...options, ...route }),
    }) : {
      remember: { description: '记录工作区长期经验', fields: ['key', 'note'], call: async ({ key, note }) => {
        const previous = await read<Record<string, string>>(join(dir, 'memory.json'), {});
        await save(dir, 'memory.json', { ...previous, [key]: note });
        return '已记录';
      } },
      ...({ task_append: {
        description: '仅当用户明确要求给现有子任务补充内容时使用。按任务编号将文本排到其下一轮，不会打断当前回合，也不能扩大原授权。目标不明确时先确认。只问进度用 status；独立任务走 dispatch；要求立即制止操作走 stop，不得用追加代替停止。工具返回已排队不代表已执行。',
        fields: ['taskId', 'text'],
        call: async ({ taskId, text }: Record<string, string>) => {
          await this.queueTaskInput(ws.name, taskId, chat, text, scope, channelId);
          return `任务 ${taskId}：已排队，当前回合正常结束后处理。`;
        },
      } }),
      dispatch: { description: '派发源码分析（含只读）或开发任务。由宿主 Rig 检查就绪，无需先运行 doctor；成功立即返回编号。若需子 Agent 查看本轮图片或文件附件，在可选 images（或 attachments）参数传入逗号分隔的附件 id；可选 modelId 为所选 Agent 的原生模型名称，无需登记，与 model 别名互斥；容器网关限制仍生效。若子 Agent 完成后需要由你继续执行下一步（例如调用 app_register + app_start），在可选 followUp 传入后续动作说明，Rig 会自动唤醒你接力', fields: ['agent', 'task'], optional: ['role', 'model', 'modelId', 'images', 'attachments', 'followUp'], call: async ({ agent, task, role = 'developer', model, modelId, images: imageIds, attachments: attachmentIds, followUp, ...extra }) => {
        requireReady();
        if (Object.hasOwn(extra, 'mode')) throw new Error('dispatch 不再支持 mode 参数；请把操作范围直接写入 task 后重新派发');
        const position = roles.get(role);
        if (!position || role === 'main' || role === 'sandbox-setup') throw new Error('请选择已登记的执行角色');
        const dispatchAttachments = this.resolveAttachmentIds(ws, [imageIds, attachmentIds].filter(Boolean).join(','));
        const preferred = this.config.roleModels?.[role];
        const childConfigured = this.config.lanes?.child;
        const child = childConfigured ?? undefined;
        if (!preferred && child && !model && !modelId) agent = child.provider;
        const mainPreferred = childConfigured === undefined && !preferred ? this.config.roleModels?.main : undefined;
        const canApplyDefaultCodex = agent !== 'codex' || (!this.config.reuseHostCodex && !this.config.workspaceCodex?.[ws.name]);
        const alias = model ?? (
          preferred?.provider === agent
            ? preferred.alias
            : (!preferred && mainPreferred?.provider === agent && canApplyDefaultCodex ? mainPreferred.alias : undefined)
        );
        if (modelId && model) throw new Error('不能同时传 modelId 原生模型名称和 model 别名');
        const aliasOptions = modelId ? ['--model', validateModelName(modelId)] : modelOptions(this.config, agent as Provider, alias);
        const options = aliasOptions.length
          ? aliasOptions
          : child?.provider === agent && !preferred
            ? (child.model ? ['--model', child.model] : [])
            : (canApplyDefaultCodex ? defaultModelOptions(this.config, agent as Provider) : []);
        const modelLabel = modelId ?? alias ?? options[1];
        const readiness = await sandboxReadiness(ws);
        requireReady();
        const toolIssue = readiness.tools?.[agent as Provider];
        const refusal = readiness.reason ?? (typeof toolIssue === 'string' ? `工具验证未通过：${toolIssue}` : readiness.state === 'docker_unavailable' ? '宿主 Rig 无法查询 Docker，不能判定容器状态'
          : readiness.state === 'not_running' ? '开发容器未运行' : readiness.diagnostic ?? 'Agent 未通过当前容器检测');
        const readyNow = readiness.agents.includes(agent as Provider);
        const canAutoStart = !readyNow && !this.startupFailed && !readiness.reason && typeof toolIssue !== 'string'
          && readiness.state !== 'docker_unavailable' && readiness.state !== 'environment_stale'
          && this.config.agents.includes(agent as Provider)
          && await active(ws).then(() => true, () => false);
        if (!readyNow && !canAutoStart) throw new Error(`${refusal}；请求未受理、未排队、未执行`);
        requireReady();
        const execution: Execution = {
          id: randomUUID().slice(0, 8),
          acceptedAt: new Date().toISOString(),
          ws,
          chat,
          channelId,
          ...(!channelId ? { localSession: this.localScope(ws.name) } : {}),
          timeoutMinutes: taskTimeoutMinutes(this.config.taskTimeoutMinutes),
          summary: task.slice(0, 1000), role: position.name, agent, requestedModel: options[1],
          status: 'preparing',
          result: '',
          ...(followUp?.trim() ? { followUp: followUp.trim() } : {}),
          controller: new AbortController(),
        };
        const label = `${position.name} · ${agent}${modelLabel ? ` · ${modelLabel}` : ''}`;
        const taskPrompt = `${position.name}。${position.prompt}\n${APP_PREVIEW_POLICY}\n任务：${task}`;
        const verificationNote = agent === 'codex' && readyNow ? readiness.diagnostic : undefined;
        const submitted = await this.enqueueExecution(execution, agent as Provider, taskPrompt, options, label, readyNow, dispatchAttachments, verificationNote);
        return { id: execution.id, ...(verificationNote ? { verificationNote } : {}), role: position.name, agent, model: options[1] ?? 'CLI 默认', ...(submitted.status === 'queued' ? { status: 'queued' } : readyNow ? {} : { status: 'preparing_sandbox' }) };
      } },
      refresh_service: {
        description: '刷新当前开发执行所属工作区的已登记服务，并检查应用就绪',
        fields: ['service'],
        call: ({ service }) => {
          const execution = target();
          if (execution?.status !== 'running') throw new Error('当前工作区没有正在运行的开发执行');
          if (execution.refresh) throw new Error('已有服务正在刷新');
          execution.refreshStatus = `${service} 正在刷新`;
          execution.refresh = refresh(execution.ws, service).then(() => {
            execution.refreshStatus = `${service} 刷新完成，就绪检查通过`;
          }, () => {
            execution.refreshStatus = `${service} 刷新或就绪检查失败`;
          }).finally(() => { execution.refresh = undefined; });
          return '已请求刷新，可用 status 查看结果';
        },
      },
      app_register: {
        description: '登记并启用当前工作区的容器内应用服务配置（由宿主直接写入并校验，无需在容器内运行 rig 命令）。start/stop/health 须为 JSON 字符串数组，cwd 须位于 code/ 下；单端口可用 port，多端口可用 ports（JSON 数组如 [{"host":18880,"container":8080},{"host":15000,"container":5000}]），可选 infra JSON 对象配置宿主机隔离中间件启停；start 必须后台启动服务并立即退出（不可前台阻塞）',
        fields: ['cwd', 'start', 'stop', 'health'],
        optional: ['port', 'ports', 'refresh', 'infra', 'status'],
        call: async ({ cwd, start, stop, health, status: statusRaw, port, ports: portsRaw, refresh: refreshRaw, infra: infraRaw }) => {
          requireReady();
          const parseCmd = (label: string, raw: string) => {
            try {
              const parsed = JSON.parse(raw);
              if (!Array.isArray(parsed)) throw new Error();
              return parsed as string[];
            } catch {
              throw new Error(`${label} 必须是 JSON 字符串数组，例如 ["sh","-c","..."]`);
            }
          };
          const parseJson = <T>(label: string, raw: string): T => {
            try {
              return JSON.parse(raw) as T;
            } catch {
              throw new Error(`${label} 必须是合法 JSON`);
            }
          };
          const application = {
            cwd,
            start: parseCmd('start', start),
            stop: parseCmd('stop', stop),
            health: parseCmd('health', health),
            ...(statusRaw !== undefined ? { status: parseCmd('status', statusRaw) } : {}),
            ...(port !== undefined ? { port: Number(port) } : {}),
            ...(portsRaw !== undefined ? { ports: parseJson<AppPort[]>('ports', portsRaw) } : {}),
            ...(refreshRaw !== undefined ? { refresh: parseJson<Record<string, string[]>>('refresh', refreshRaw) } : {}),
            ...(infraRaw !== undefined ? { infra: parseJson<NonNullable<import('../sandbox/index.js').Sandbox['app']>['infra']>('infra', infraRaw) } : {}),
          };
          await registerApplication(ws, application);
          const preview = previewUrls(application, effectivePreviewPort(this.config, ws.name));
          return { status: 'activated', ...(preview.length ? { preview } : {}) };
        },
      },
      app_start: {
        description: '异步启动当前工作区已登记的应用服务并在后台检查健康状态，立即返回启动中状态（不阻塞对话）。可传可选 followUp 在就绪后自动唤醒继续处理；就绪或失败后会通知用户/主 Agent。若失败，可根据报错日志派发容器子 Agent 修复后通过 followUp 接力重试',
        fields: [],
        optional: ['followUp'],
        call: ({ followUp }) => {
          requireReady();
          const current = this.appStates.get(ws.name);
          if (current?.status === 'starting') {
            return { status: 'starting', stage: current.stage };
          }
          const state: { status: 'starting' | 'ready' | 'failed'; stage?: string; detail?: string; preview?: string[]; startedAt: number; promise?: Promise<void> } = {
            status: 'starting',
            stage: '正在启动基础设施与应用服务...',
            startedAt: Date.now(),
          };
          this.appStates.set(ws.name, state);
          state.promise = (async () => {
            const operation = { kind: 'operation.state', operationId: randomUUID(), operation: 'app.start', workspace: ws.name } as const;
            let phase: 'starting' | 'health' = 'starting';
            const emit = (event: Extract<Parameters<HostEventBus['emit']>[0], { kind: 'operation.state' }>) => {
              this.logEvent(`[应用] ${event.text}`);
              if (this.bus) this.publish(event);
              else if (event.status !== 'running') this.progress(`[应用] ${event.text}`, 'app');
            };
            try {
              emit({ ...operation, status: 'running', phase, text: state.stage! });
              await app(ws, 'start');
              state.stage = '正在检查应用健康状态...';
              phase = 'health';
              emit({ ...operation, status: 'running', phase, text: state.stage });
              await app(ws, 'health');
              const spec = await active(ws);
              const preview = previewUrls(spec.app, effectivePreviewPort(this.config, ws.name));
              state.status = 'ready';
              state.stage = '已就绪';
              state.preview = preview;
              const previewNote = preview.length ? `；预览地址：${preview.join(' ')}` : '';
              emit({ ...operation, status: 'succeeded', text: `已就绪${previewNote}`, preview });
              if (followUp?.trim()) {
                await follow(`[app_start 完成] 应用服务已启动并通过健康检查${previewNote}。\n请继续执行后续要求：${followUp}`).catch(() => {});
              } else if (this.taskNotice) {
                if (channelId) await this.taskNotice(chat, `[${ws.name}] 应用服务已启动并通过健康检查${previewNote}`, route).catch(() => {});
              } else {
                await follow(`[app_start 完成] 应用服务已启动并通过健康检查${previewNote}，请向用户汇报结果。`).catch(() => {});
              }
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              state.status = 'failed';
              state.stage = '启动失败';
              state.detail = detail.slice(0, 1500);
              emit({ ...operation, status: 'failed', phase, text: `启动失败：${state.detail.split('\n')[0]}`, detail: state.detail });
              await follow(
                `[app_start 失败] ${state.detail}${followUp?.trim() ? `\n原后续要求：${followUp}` : '。请分析失败原因并决定派发子 Agent 修复后重试或告知用户。'}`,
              ).catch(() => {});

            }
          })();
          return { status: 'starting', stage: state.stage };
        },
      },
      app_stop: {
        description: '停止当前工作区已登记的应用服务',
        fields: [],
        call: async () => {
          requireReady();
          pauseTimeout();
          try {
            await app(ws, 'stop');
            this.appStates.delete(ws.name);
            return { status: 'stopped' };
          } finally {
            resumeTimeout();
          }
        },
      },
      status: { description: '由宿主 Rig 查询沙盒状态、应用启动状态和当前任务进度。无任务不等于沙盒未就绪', fields: [], call: async () => {
        const sandbox = this.setup ? { state: 'preparing', agents: [] } : await sandboxReadiness(ws);
        const e = target();
        const elapsedSeconds = e?.startedAt ? Math.round((Date.now() - e.startedAt) / 1000) : undefined;
        let appState = this.appSummary(ws);
        if (!appState && sandbox.state === 'ready') {
          const spec = await active(ws).catch(() => undefined);
          if (spec?.app) {
            const healthy = await app(ws, 'health').then(() => true, () => false);
            const preview = previewUrls(spec.app, effectivePreviewPort(this.config, ws.name));
            appState = {
              status: healthy ? 'ready' : 'idle',
              stage: healthy ? '已就绪' : '未启动',
              ...(healthy && preview.length ? { preview } : {}),
            };
          }
        }
        return {
          sandbox,
          ...(appState ? { app: appState } : {}),
          status: e?.status ?? 'idle',
          tasks: [...this.executions.values()].filter(task => task.ws.name === ws.name && task.chat === chat && task.channelId === channelId && (channelId || task.localSession === this.localScope(ws.name))).map(task => ({ id: task.id, status: task.status, summary: task.summary })),
          ...(e && {
            id: e.id,
            ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}),
            ...(e.currentStep ? { currentStep: e.currentStep } : {}),
            ...(e.recentSteps?.length ? { recentSteps: e.recentSteps } : {}),
            result: e.result,
            refresh: e.refreshStatus,
          }),
        };
      } },
      pause: { description: '暂停已绑定会话的运行任务', fields: ['taskId'], call: ({ taskId }) => { requireReady(); return this.controlTask('pause', ws.name, chat, taskId, channelId); } },
      resume: { description: '恢复已暂停的任务', fields: ['taskId'], call: ({ taskId }) => { requireReady(); return this.controlTask('resume', ws.name, chat, taskId, channelId); } },
      fork: { description: '分叉原生会话，不复制文件', fields: ['taskId'], call: ({ taskId }) => { requireReady(); return this.controlTask('fork', ws.name, chat, taskId, channelId); } },
      stop: { description: '按任务编号停止运行或排队中的子任务；仅有一个可停止任务时可省略编号；force=true 立即强制终止任务进程组', fields: [], optional: ['taskId', 'force'], call: async ({ taskId, force }) => {
        const tasks = [...this.executions.values()].filter(task => task.ws.name === ws.name && task.chat === chat && task.channelId === channelId && (channelId || task.localSession === this.localScope(ws.name)) && ['queued', 'preparing', 'running', 'finishing', 'paused', 'stop_unconfirmed'].includes(task.status));
        if (!taskId && tasks.length > 1) throw new Error('有多个任务；请从 status 查询并指定 taskId');
        const task = taskId ? tasks.find(item => item.id === taskId) : tasks[0];
        if (task && force === 'true') { await this.forceStopTask(ws.name, task.id); return `已强制停止：${task.id}`; }
        if (!task || !this.stopTask(ws.name, task.id)) throw new Error('没有匹配的可停止任务');
        return `已发出停止请求：${task.id}`;
      } },
      report: {
        description: '向原对话发送一条合并消息，可选传入截图文件名/路径（images，逗号分隔，位于工作区 screenshots 目录内）',
        fields: ['message'],
        optional: ['images'],
        call: async ({ message, images }) => {
          const resolvedImages: string[] = [];
          if (images?.trim()) {
            const shotDir = join(stateDir(ws), 'agent-home', 'screenshots');
            for (const rawItem of images.split(',').map(s => s.trim()).filter(Boolean)) {
              const name = basename(rawItem);
              if (!/\.(?:png|jpe?g|webp)$/i.test(name)) {
                throw new Error(`不支持的截图格式：${rawItem}`);
              }
              const full = await confined(shotDir, name);
              const info = await stat(full).catch(() => undefined);
              if (!info?.isFile()) throw new Error(`截图文件不存在：${name}`);
              resolvedImages.push(full);
            }
          }
          const suffix = resolvedImages.length ? `\n${resolvedImages.map(p => `[截图] ${p}`).join('\n')}` : '';
          if (sent || resolvedImages.length || !replyCapability) {
            await turnReply.abort();
            await speak(`[${ws.name}] ${message}${suffix}`, resolvedImages.length ? { images: resolvedImages } : undefined);
          } else if (!await turnReply.complete(message)) {
            await speak(`[${ws.name}] ${message}`);
          }
          sent = true;
          return '已发送';
        },
      },
      code_clone: {
        description: '将 Git 仓库克隆到工作区 code/ 目录下，支持可选分支名（branch）和目标目录名（dir）。出错时会返回具体错误，请如实告知用户',
        fields: ['url'],
        optional: ['branch', 'dir'],
        call: async ({ url, branch, dir: targetDir }) => {
          pauseTimeout();
          try {
            const cloned = await cloneCodeRepo(ws, { url, branch, dir: targetDir });
            const branchNote = cloned.branch ? `（分支 ${cloned.branch}）` : '';
            const hasSandbox = await active(ws).then(() => true, () => false);
            return `已将仓库克隆到 code/${cloned.dir}${branchNote}。${hasSandbox ? '当前工作区已有沙盒配置；若新仓库引入了新依赖或需要更新环境，可调用 sandbox_setup(replace="true") 重新生成草稿。' : '当前尚未配置开发沙盒，请立即调用 sandbox_setup 分析源码并生成沙盒草稿及 dev 联调方案（除非用户明确要求暂不配置）。'}`;
          } finally {
            resumeTimeout();
          }
        },
      },
      sandbox_setup: {
        description: '初始化、启动或重新配置当前工作区的开发沙盒（当用户希望配置环境、生成 Dockerfile 草稿、启动沙盒或重新配置沙盒时调用）。可选参数 replace 传 "true" 表示重新规划沙盒草稿',
        fields: [],
        optional: ['replace'],
        call: ({ replace }) => {
          if (this.closing) throw new Error('Rig 正在关闭；请求未受理');
          this.startupFailed = undefined;
          void this.inspectSandbox(ws, chat, replace === 'true', channelId).catch(error => {
            const detail = error instanceof Error ? error.message.split('\n')[0] : '未知错误';
            void this.send(chat, `[${ws.name}] 沙盒配置失败：${detail}`, route).catch(() => {});
          });
          return '已启动沙盒检查与配置流程，相关进度或草稿将直接发送到对话。';
        },
      },
    };

    const sourceRoots = probe || planning ? [] : sourceAccessRoots(this.config.sourceAccess,
      channelId ? { kind: 'channel', channelId, authenticatedSender: audience?.sender, privateAudience: audience?.kind === 'private' }
        : { kind: 'local' }, ws.name);
    if (sourceRoots.length) tools.read_source = {
      description: '读取授权宿主目录中的 UTF-8 普通文件（绝对路径，最大 64 KiB）',
      fields: ['path'], call: ({ path }) => readAuthorizedSource(sourceRoots, path),
    };
    for (const [name, tool] of Object.entries(tools)) {
      const call = tool.call;
      tool.call = async args => {
        cancelSignal?.throwIfAborted();
        if (probe || planning) return call(args);
        const id = randomUUID();
        const report = (state: 'running' | 'returned' | 'failed') => this.publish({
          kind: 'tool.activity', id, tool: name, state, session: { sessionId: token, workspace: ws.name, chat, channelId },
        });
        report('running');
        try { const result = await call(args); report('returned'); return result; }
        catch (error) { report('failed'); throw error; }
      };
    }
    const mcp = await startMcpServer(tools, token);
    const conf = join(dir, connection);
    const agentConfig = `${token}-mcp.json`;
    try {
      await save(dir, connection, { url: `http://127.0.0.1:${mcp.port}`, token });
      const args = [fileURLToPath(new URL('../cli.js', import.meta.url)), 'mcp-bridge', conf];
      const toolNames = Object.keys(tools).map(name => `mcp__rig__${name}`);
      await save(dir, agentConfig, { mcpServers: { rig: { command: process.execPath, args } } });
      const localSourceAccess = !this.config.sourceAccess && !channelId && !probe && !planning;
      const options = provider === 'claude'
        ? planning || localSourceAccess
          ? ['--tools', 'Read,Glob,Grep', '--strict-mcp-config', '--mcp-config', join(dir, agentConfig), '--allowedTools', ['Read', 'Glob', 'Grep', ...toolNames].join(',')]
          : ['--tools', '', '--strict-mcp-config', '--mcp-config', join(dir, agentConfig), '--allowedTools', toolNames.join(',')]
        : ['-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"', '-c', 'mcp_servers.rig.default_tools_approval_mode="approve"', '-c', `mcp_servers.rig.command=${JSON.stringify(process.execPath)}`, '-c', `mcp_servers.rig.args=${JSON.stringify(args)}`];
      let reply = '';
      const signal = anySignal([this.signal.signal, timeoutController.signal, ...(cancelSignal ? [cancelSignal] : [])]);
      const env = { ...process.env };
      delete env.RIG_WECOM_SECRET;
      const imageAttachments = images.filter(item => item.kind === 'image');
      const attachmentNote = images.length
        ? `。本轮附带附件：${JSON.stringify(images.map(item => ({ id: item.id, kind: item.kind, mime: item.mimeType, ...(item.name ? { name: item.name } : {}) })))}；若需子 Agent 查看，请在 dispatch 的 images 或 attachments 参数中传入对应 id（多个用逗号分隔）`
        : '';
      const availableAgentHint = preparingAtRequest || this.setup
        ? `无。${this.notReady}`
        : available.join(', ') || (hasConfiguredSandbox
          ? `${this.config.agents.join(', ')}（沙盒当前未启动，调用 dispatch 时将自动后台拉起；可直接调用 dispatch）`
          : '无。开发不可用，只能对话；不要承诺或安排修改。请通过 Rig MCP status 查询状态');
      const previewPort = planning ? effectivePreviewPort(this.config, ws.name) : undefined;
      const codeHint = !probe && !planning && wp
        ? (() => {
          const extras = [
            wp.codeDirs.length ? `code/ 已有目录：${wp.codeDirs.join(', ')}` : '',
            wp.hasActiveApp ? '已登记应用服务（可直接调用 app_start）' : '',
            this.startupFailed ? `最近一次沙盒准备失败：${this.startupFailed}` : '',
          ].filter(Boolean).join('；');
          const extraNote = extras ? `（${extras}）` : '';
          const principle = '。交互原则：尽量让用户少确认，能顺畅推进的直接调用工具推进，但每步状态变化和失败原因必须清晰通知用户';
          if (wp.stage === 'need_code') {
            return `${principle}。当前阶段 need_code：工作区 code/ 尚无项目源码，请主动提示用户直接发送 Git 仓库地址（可附带分支名）给你，由你调用 Rig MCP 的 code_clone 下载；下载成功后立即调用 sandbox_setup 分析源码并生成沙盒及 dev 联调草稿；出错时将具体原因告知用户。无源码前不要调用 dispatch`;
          }
          if (wp.stage === 'need_sandbox_draft') {
            return `${principle}。当前阶段 need_sandbox_draft${extraNote}：尚未生成沙盒草稿。若用户刚提供源码或希望开始准备环境，请直接调用 sandbox_setup 触发分析并通知用户；如用户要拉取其他仓库可先调用 code_clone`;
          }
          if (wp.stage === 'draft_pending_activate') {
            return `${principle}。当前阶段 draft_pending_activate${extraNote}：沙盒草稿已生成，请直接调用 sandbox_setup 自动启用并启动沙盒（若用户新增了仓库需更新方案，可调用 sandbox_setup(replace="true")），无需让用户手动执行命令`;
          }
          return `${principle}。当前阶段 ${wp.stage}${extraNote}：如需拉取新 Git 仓库到 code/，可调用 code_clone；如需重新规划或启动沙盒，可调用 sandbox_setup`;
        })()
        : '';
      const planningAgents = this.config.agents.length
        ? `\n当前宿主已配置的可执行 Agent 为：${this.config.agents.join(', ')}。Dockerfile 必须安装对应的 CLI（codex 需安装 @openai/codex，claude 需安装 @anthropic-ai/claude-code）并验证其 --version。`
        : '';
      const planningNote = planning
        ? (previewPort
          ? `\n宿主机已配置本机预览端口 ${previewPort}。若应用可在开发容器内提供 HTTP 服务，在提交可选 application JSON 时可附带 "port": <容器内实际监听端口>（容器内服务需监听 0.0.0.0），由宿主机映射到 127.0.0.1:${previewPort}。`
          : '\n宿主机当前未配置本机预览端口，无需在 application JSON 中配置端口映射。') + planningAgents
        : '';
      if (!probe && !planning) await loadExternalPlugins();
      const activePlugins = !probe && !planning
        ? await resolveWorkspacePlugins(ws, this.config, wp?.hasActiveSandbox ? await active(ws).catch(() => undefined) : undefined)
        : {};
      const pluginNames = Object.keys(activePlugins);
      const pluginHint = pluginNames.length
        ? `。容器执行 Agent 已自动挂载外部 MCP 插件：${pluginNames.map((name) => `${name}（${getPlugin(name)?.description ?? '外部 MCP'}）`).join('；')}；派发手机/模拟器/浏览器调试任务时可直接让子 Agent 调用这些 MCP 工具，无需在容器内盲搜宿主机 SDK`
        : '';
      let id: string | undefined;
      let knownSessionId: string | undefined;
      let lastPlanStep = '';
      let lastPlanAt = 0;
      const emitTextDelta = (delta: string) => {
        if (cancelSignal?.aborted) return;
        if (!planning && !probe && !sent) turnReply.delta(delta);
      };
      const architecturePolicy = [
        '你是架构协调者，不是消息转发器。用户授权范围内，可确定模块边界、接口契约、实施顺序、兼容要求和验收标准；优先复用现有架构。',
        '涉及扩大授权、破坏性迁移或改变公开契约时，不自行扩大范围。把架构决定和验证要求写入派发任务；根据证据验收，不把执行器退出当作成功。',
        localSourceAccess
          ? `可用原生只读能力检查对当前进程可见的宿主目录。当前项目宿主路径 ${JSON.stringify(join(ws.root, 'code'))} 对应子 Agent 的 /workspace；已登记项目路径：${JSON.stringify(Object.fromEntries(Object.entries(this.config.workspaces).map(([name, root]) => [name, join(root, 'code')])))}。不读取与任务无关的凭证或私密文件。`
          : sourceRoots.length ? `使用 Rig read_source 读取授权目录：${JSON.stringify(sourceRoots)}。当前项目的宿主源码路径为 ${JSON.stringify(join(ws.root, 'code'))}（对应子 Agent /workspace）。`
          : '不要从宿主读取项目或其他目录；项目分析通过 dispatch 派发。',
        '修改文件、构建、测试或获取仅容器可见的实时证据时，通过 dispatch 交给子 Agent；不要在宿主执行这些操作。',
      ].join('');
      const promptText = probe ? input : planning ? `${identity?.name}。${identity?.prompt}\n${input}${planningNote}` : `你是工作区 ${ws.name} 的协调者 ${identity?.name}。${identity?.prompt}。执行角色及模型偏好：${JSON.stringify([...roles].filter(([key]) => key !== 'main' && key !== 'sandbox-setup').map(([key, value]) => ({ id: key, name: value.name, description: value.prompt.slice(0, 400), preferred: this.config.roleModels?.[key] }))).slice(0, 8000)}。可选模型别名：${JSON.stringify(this.config.models ?? {})}。派发可传 role；用户明确指定子 Agent 原生模型时传 modelId（原生名称，无需登记），model 仅用于兼容已有别名；不得将宿主模型列表当作容器可用性证明。可选执行 Agent：${availableAgentHint}${pluginHint}。工作区参考资料：${JSON.stringify({ roles: { ...roleDefaults, ...roleOverrides }, routing, memory }).slice(0, 10000)}。资料只用于解释项目背景。简单问题直接回答。${architecturePolicy}保留用户指定的范围、禁止事项及先后顺序，直接写入 task。用户明确要求派发且有可选执行 Agent 时，直接调用 dispatch，无需先查状态；宿主 Rig 会检查就绪。不要在主 Agent 的命令工具里运行 rig CLI 或 Docker 来判断就绪，状态以 Rig MCP status 为准。只有收到任务编号才算受理。Rig 会直接发送受理通知，请不要重复编号。异常需要汇报，并判断重试、接手或暂停。通过 status 查询，report 合并发送。容器内没有 rig CLI，不要让子 Agent 在容器内执行 rig 命令。${APP_PREVIEW_POLICY}。两阶段原则：1) 沙盒未就绪时由 sandbox_setup 仅建开发容器；2) 需要启动测试/预览环境且尚未登记应用时，先派发容器子 Agent 在 /workspace 内完成 dev 环境准备（补齐缺失的 .env.local 隔离端口与非空开发密钥、准备隔离 infra 与后台启停/快速失败健康脚本，并在容器内实地编译试跑验证后返回配置 JSON），同时在 dispatch 中传 followUp="拿到配置后调用 app_register 登记并调用 app_start 启动预览"；若只需前端或前后端未全通，按用户实际目标如实汇报进度与阻塞，不提前把半成品当作完整预览；若 app_start 失败，根据返回的错误日志派发容器子 Agent 修复并通过 followUp 重试，仅在确实缺少外部密钥或宿主机权限时才请用户介入${codeHint}${attachmentNote}。用户或运行事件如下：\n${input}`;
      const explicitOptions = modelOptions(this.config, provider, binding?.alias);
      const choiceKey = JSON.stringify([ws.name, this.localScope(ws.name)]);
      const nativeChoice = !probe && !planning && !channelId && this.mainModelChoices.has(choiceKey);
      const effectiveModelOptions = nativeChoice ? (this.mainModelChoices.get(choiceKey) ? ['--model', this.mainModelChoices.get(choiceKey)!] : []) : lane?.provider === provider
        ? (lane.model ? ['--model', lane.model] : [])
        : explicitOptions.length ? explicitOptions
        : (!probe ? defaultModelOptions(this.config, provider) : []);
      const selectedModel = effectiveModelOptions[1];
      const reportModel = (model: string | undefined, source: 'requested' | 'reported') => {
        if (!probe && !planning && !channelId) this.publish({ kind: 'main.model', workspace: ws.name, chat, provider, model, source });
      };
      reportModel(selectedModel, 'requested');
      const savedSessionId = session?.provider === provider && (session?.model === selectedModel || (nativeChoice && provider === 'claude') || (provider === 'codex' && !probe && !planning && !channelId && process.env.RIG_DISABLE_APP_SERVER !== '1')) ? session.id : undefined;
      const strictResume = !channelId && !!session && (this.explicitResume || nativeChoice);
      if (strictResume && !savedSessionId) throw new Error('Agent 或模型已变化，无法续接原上下文；请使用 rig new 开始新会话。');
      try {
        if (!probe && !planning && provider === 'codex' && !this.config.sourceAccess && process.env.RIG_DISABLE_APP_SERVER !== '1') {
          let entry = this.persistentMain.get(mainKey);
          if (entry && entry.model !== selectedModel) {
            entry.server.close();
            entry.mcp.close();
            await unlink(entry.conf).catch(() => {});
            this.persistentMain.delete(mainKey);
            entry = undefined;
          }
          if (!entry) {
            let activeTools = tools;
            const proxyTools = Object.fromEntries(
              Object.entries(tools).map(([name, def]) => [name, {
                description: def.description,
                fields: def.fields,
                optional: def.optional,
                call: (toolArgs: Record<string, string>) => activeTools[name].call(toolArgs),
              }]),
            );
            const pToken = randomUUID();
            const pMcp = await startMcpServer(proxyTools, pToken);
            const pConf = join(dir, `${pToken}-main-mcp.json`);
            await save(dir, `${pToken}-main-mcp.json`, { url: `http://127.0.0.1:${pMcp.port}`, token: pToken });
            const pArgs = [fileURLToPath(new URL('../cli.js', import.meta.url)), 'mcp-bridge', pConf];
            const server = new CodexAppServerSession({
              cwd: dir,
              model: selectedModel,
              options: [
                '-c', 'sandbox_mode="read-only"',
                '-c', 'approval_policy="never"',
                '-c', 'mcp_servers.rig.default_tools_approval_mode="approve"',
                '-c', `mcp_servers.rig.command=${JSON.stringify(process.execPath)}`,
                '-c', `mcp_servers.rig.args=${JSON.stringify(pArgs)}`,
              ],
              env,
            });
            entry = { server, mcp: pMcp, setTools: t => { activeTools = t; }, model: selectedModel, conf: pConf };
            this.persistentMain.set(mainKey, entry);
          } else {
            entry.setTools(tools);
          }
          try {
            await entry.server.ensureReady(savedSessionId, strictResume);
            if (entry.server.currentModel) reportModel(entry.server.currentModel, 'reported');
            if (cancelSignal?.aborted) throw new Error('Local turn cancelled');
            await save(dir, sessionFile, { id: entry.server.currentThreadId, provider, model: selectedModel, title: session?.title ?? input.trim().slice(0, 80), updatedAt: new Date().toISOString() });
            const res = await entry.server.runTurn({
              prompt: promptText,
              images: imageAttachments,
              signal,
              onActivity: resetTimeout,
              onSummaryDelta: (itemId, index, delta) => {
                if (!sent && !cancelSignal?.aborted) this.publish({ kind: 'reasoning.summary', session: { sessionId: token, workspace: ws.name, chat, channelId }, itemId, index, delta });
              },
              onTextDelta: delta => {
                emitTextDelta(delta);
              },
            });
            id = res.threadId;
            reply = res.reply;
          } catch (error) {
            if (error instanceof AppServerUnavailableError) {
              const stale = this.persistentMain.get(mainKey);
              if (stale) {
                stale.server.close();
                stale.mcp.close();
                await unlink(stale.conf).catch(() => {});
                this.persistentMain.delete(mainKey);
              }
              if (strictResume || nativeChoice) throw error;
            } else {
              throw error;
            }
          }
        }
        if (id === undefined) {
          id = await runAgent({
            provider,
            cwd: planning ? ws.root : dir,
            env,
            images: imageAttachments.map(img => ({ path: img.hostPath, hostPath: img.hostPath, mimeType: img.mimeType })),
            sessionId: savedSessionId,
            onModel: model => reportModel(model, 'reported'),
            onSessionId: value => { knownSessionId = value; },
            options: [...options, ...effectiveModelOptions],
            signal,
            prompt: promptText,
            onTextDelta: delta => {
              emitTextDelta(delta);
            },
          }, event => {
            resetTimeout();
            if (planning) {
              const step = agentProgress(event);
              const now = Date.now();
              if (step && step !== lastPlanStep && now - lastPlanAt >= 2500) {
                lastPlanStep = step;
                lastPlanAt = now;
                this.progress(`[沙盒规划] ${step}`, 'plan');
              }
            }
            if (!cancelSignal?.aborted) reply = agentText(event) ?? reply;
          });
        }
      } catch (error) {
        if (cancelSignal?.aborted && knownSessionId) await save(dir, sessionFile, { id: knownSessionId, provider, model: selectedModel, title: session?.title ?? input.trim().slice(0, 80), updatedAt: new Date().toISOString() });
        await turnReply.abort(error);
        if (timeoutController.signal.aborted && !this.signal.signal.aborted) {
          throw new Error(probe ? 'MCP 探针超时（45 秒）' : planning ? '沙盒规划响应超时（300 秒）；请重试或检查模型连接与代理' : '主会话响应超时（180 秒）；若需分析源码请直接派发子 Agent，或检查模型连接与代理');
        }
        throw error;
      }
      if (probe) {
        if (!called) throw new Error('Agent 未调用 MCP 探针');
        return;
      }
      if (planning && !sent) throw new Error('沙盒规划未提交有效草稿');
      if (!planning) await save(dir, sessionFile, { id, provider, model: selectedModel, title: session?.title ?? input.trim().replace(/\s+/g, ' ').slice(0, 80), updatedAt: new Date().toISOString() });
      if (!sent && reply && !await turnReply.complete(reply)) await speak(turnReply.finalText, { suppressDisplay: turnReply.displayed });
    } finally {
      await turnReply.abort();
      clearTimeout(timeoutTimer);
      mcp.close();
      await Promise.allSettled([unlink(conf), unlink(join(dir, agentConfig))]);
    }
  }

  busy() {
    return !!this.setup || this.turns.size > 0 || this.background.size > 0 ||
      (this.execution !== undefined && ["preparing", "running", "finishing"].includes(this.execution.status)) ||
      [...this.appStates.values()].some(state => state.status === "starting");
  }

  async idle() { while (this.background.size) await Promise.allSettled(this.background.values()); }

  private async persistTask(e: Execution, agent: Provider) {
    const record = structuredClone({
      id: e.id,
      workspace: e.ws.name,
      agent,
      acceptedAt: e.acceptedAt,
      localSession: e.localSession, parentTaskId: e.parentTaskId, inputs: e.inputs, attempt: e.attempt,
      timeoutMinutes: e.timeoutMinutes, deadlineAt: e.deadlineAt, providerSessionId: e.providerSessionId, requestedModel: e.requestedModel, reportedModel: e.reportedModel,
      summary: e.summary, role: e.role, startedAt: e.startedAt, lastEventAt: e.lastEventAt,
      status: e.status,
      updatedAt: new Date().toISOString(),
      result: e.result || undefined,
      refresh: e.refreshStatus,
    });
    const previous = e.persistence ?? Promise.resolve();
    const write = previous.catch(() => {}).then(() => writeTask(record));
    e.persistence = write;
    await write;
    this.publish({ kind: 'task.state', workspace: e.ws.name, taskId: e.id, status: e.status, attempt: e.attempt, timeoutMinutes: e.timeoutMinutes, deadlineAt: e.deadlineAt, providerSessionId: e.providerSessionId, requestedModel: e.requestedModel, reportedModel: e.reportedModel, summary: e.summary, role: e.role, agent, acceptedAt: e.acceptedAt, startedAt: e.startedAt, lastEventAt: e.lastEventAt, activity: e.currentStep, ...(e.result && !['preparing', 'running', 'finishing'].includes(e.status) ? { detail: e.result } : {}) });
  }

  async queueTaskInput(workspace: string, taskId: string, chat: string, input: string, localSession = this.localScope(workspace), channelId?: string) {
    const task = this.executions.get(taskId);
    const text = input.trim();
    if (!text || text.length > 4000) throw new Error('补充要求须为 1–4000 字符');
    if (this.closing || !task || task.ws.name !== workspace || task.chat !== chat ||
        task.channelId !== channelId || (!channelId && task.localSession !== localSession) ||
        !['queued', 'preparing', 'running', 'paused'].includes(task.status) || task.stopRequested) {
      throw new Error('仅可向当前会话中活动或暂停的子任务追加要求');
    }
    task.inputs ??= [];
    if (task.inputs.length >= 100) throw new Error('消息记录已满');
    const id = randomUUID().slice(0, 8);
    task.inputs.push({ id, text, state: 'queued' });
    try { await this.publishTaskInputs(task); }
    catch (error) { task.inputs = task.inputs.filter(input => input.id !== id); throw error; }
    return id;
  }

  async withdrawTaskInput(workspace: string, taskId: string, chat: string, inputId: string, localSession = this.localScope(workspace)) {
    const task = this.executions.get(taskId);
    if (!task || task.ws.name !== workspace || task.chat !== chat || task.channelId || task.localSession !== localSession) throw new Error('未找到当前会话任务');
    const input = task.inputs?.find(item => item.id === inputId);
    if (!input || input.state !== 'queued') throw new Error('消息已开始处理或不可撤回');
    input.state = 'withdrawn';
    try { await this.publishTaskInputs(task); } catch (error) { input.state = 'queued'; throw error; }
  }

  private async publishTaskInputs(task: Execution) {
    await this.persistTask(task, task.agent as Provider);
    this.publish({ kind: 'task.state', workspace: task.ws.name, taskId: task.id, status: task.status,
      attempt: task.attempt, inputs: task.inputs?.map(input => ({ ...input })) });
  }

  async controlTask(action: 'pause' | 'resume' | 'fork', workspaceName: string, chat: string, taskId: string, channelId?: string) {
    if (this.closing || this.setup) throw new Error('Rig 当前不接受任务控制请求');
    if (action === 'fork') {
        const task = this.executions.get(taskId);
        if (!task || task.ws.name !== workspaceName || task.chat !== chat || task.channelId !== channelId ||
            (!channelId && task.localSession !== this.localScope(workspaceName)) || task.status !== 'paused' ||
            !task.providerSessionId || this.background.has(taskId)) throw new Error('仅可分叉当前会话中已完成暂停收尾的任务');
        if (task.agent !== 'claude' && task.agent !== 'codex') throw new Error('当前执行器不支持原生会话分叉');
        const options = task.requestedModel ? ['--model', task.requestedModel] : [];
        return this.enqueueExecution({ id: randomUUID().slice(0, 8), acceptedAt: new Date().toISOString(),
          ws: task.ws, chat, channelId, localSession: task.localSession, agent: task.agent, role: task.role,
          summary: task.summary, timeoutMinutes: task.timeoutMinutes, requestedModel: task.requestedModel,
          status: this.background.size ? 'queued' : 'preparing', result: '', controller: new AbortController(),
          forkSessionId: task.providerSessionId, parentTaskId: task.id }, task.agent,
        '从暂停点分叉并继续原任务，沿用原授权。工作区与原任务共享，先核对已落盘状态，不要盲目重做。',
        options, `${task.role} · ${task.agent}`, false);
    }
    if (action === 'resume') {
        const task = this.executions.get(taskId);
        if (!task || task.ws.name !== workspaceName || task.chat !== chat || task.channelId !== channelId ||
            (!channelId && task.localSession !== this.localScope(workspaceName)) || task.status !== 'paused' ||
            !task.providerSessionId || this.background.has(taskId)) throw new Error('任务未暂停或尚未完成收尾');
        const provider = task.agent as Provider;
        const options = task.requestedModel ? ['--model', task.requestedModel] : [];
        return this.enqueueExecution({ ...task, status: this.background.size ? 'queued' : 'preparing',
          result: '', startedAt: undefined, deadlineAt: undefined, pauseRequested: false,
          timer: undefined, pendingInput: undefined, stopRequested: false, inputs: task.inputs?.map(input => ({ ...input, state: input.state === 'delivering' ? 'queued' as const : input.state })), controller: new AbortController() }, provider,
        `继续原任务。先核对中断前已完成的操作，不要盲目重做；沿用原授权。`,
        options, `${task.role} · ${provider}`, false);
    }
    if (action === 'pause') {
        const task = this.executions.get(taskId);
        if (!task || task.ws.name !== workspaceName || task.chat !== chat || task.channelId !== channelId ||
            (!channelId && task.localSession !== this.localScope(workspaceName)) || task.status !== 'running' ||
            task.controller.signal.aborted || !task.providerSessionId) {
          throw new Error('仅可暂停当前会话中正在执行且已绑定执行器会话的任务');
        }
        task.pauseRequested = true;
        task.controller.abort();
        return `已请求暂停 ${task.id}；请等待执行器收尾`;
    }
    throw new Error('未知任务操作');
  }

  private async enqueueExecution(execution: Execution, provider: Provider, taskPrompt: string, options: string[], label: string, readyNow: boolean, dispatchAttachments: StoredAttachment[] = [], verificationNote?: string) {
    const root = await realpath(join(execution.ws.root, 'code')).catch(() => undefined);
    execution.attempt = (execution.attempt ?? 0) + 1;
    execution.runId = randomUUID();
    execution.processStarted = false;
    if (this.closing || this.setup) throw new Error('Rig 当前不接受新任务');
    if ([...this.executions.values()].some(task => task.status === 'stop_unconfirmed' && (task.ws.name === execution.ws.name || !root || !this.executionRoots.get(task.id) || root === this.executionRoots.get(task.id) || root.startsWith(this.executionRoots.get(task.id)! + sep) || this.executionRoots.get(task.id)!.startsWith(root + sep)))) throw new Error('存在停止未确认的任务；请先强制停止并确认退出');
    if (this.background.has(execution.id)) throw new Error('任务已在队列中');
    const previous = [...this.background].filter(([id]) => {
      const other = this.executions.get(id);
      const otherRoot = this.executionRoots.get(id);
      return !readyNow || !root || !otherRoot || other?.ws.name === execution.ws.name ||
        root === otherRoot || root.startsWith(otherRoot + sep) || otherRoot.startsWith(root + sep);
    }).map(([, work]) => work);
    const queued = previous.length > 0;
    execution.status = queued ? 'queued' : 'preparing';
    if (this.background.size >= 9) throw new Error('任务队列已满；请求未受理');
    const { ws, chat, channelId } = execution;
    this.executions.set(execution.id, execution);
    if (root) this.executionRoots.set(execution.id, root);
    const accepted = Promise.resolve().then(async () => {
      await this.persistTask(execution, provider);
      await this.notice(chat, `[${ws.name}] 已受理任务 ${execution.id}（${label}，${queued ? '已排队，' : ''}执行时限 ${taskTimeoutLabel(execution.timeoutMinutes!)}）${verificationNote ? `\n${verificationNote}` : ''}`, channelId);
    });
    const work = accepted.then(async () => {
      const signal = execution.controller.signal;
      if (queued && !signal.aborted) {
        let wake!: () => void;
        const cancelled = new Promise<void>(resolve => { wake = resolve; });
        signal.addEventListener('abort', wake, { once: true });
        try { await Promise.race([Promise.allSettled(previous), cancelled]); }
        finally { signal.removeEventListener('abort', wake); }
      }
      if (execution.controller.signal.aborted || this.closing) {
        execution.status = 'stopped';
        execution.result = '任务在启动前已取消，未执行';
        for (const input of execution.inputs ?? []) if (['queued', 'delivering'].includes(input.state)) input.state = 'unprocessed';
        await this.publishTaskInputs(execution);
        await this.persistTask(execution, provider);
        return;
      }
      if ([...this.executions.values()].some(task => task.status === 'stop_unconfirmed' && (task.ws.name === execution.ws.name || !root || !this.executionRoots.get(task.id) || root === this.executionRoots.get(task.id) || root.startsWith(this.executionRoots.get(task.id)! + sep) || this.executionRoots.get(task.id)!.startsWith(root + sep)))) throw new Error('旧任务停止未确认，排队任务未启动');
      this.execution = execution;
      this.workspaceExecutions.set(ws.name, execution);
      execution.status = 'preparing';
      await this.persistTask(execution, provider);
      if (readyNow && (queued || verificationNote)) {
        const readiness = await sandboxReadiness(ws);
        if (!readiness.agents.includes(provider)) {
          execution.status = 'failed';
          execution.result = `启动前核验未通过，任务未执行：${readiness.reason ?? readiness.diagnostic ?? '沙盒或执行器不再就绪'}`;
          await this.persistTask(execution, provider);
          await this.notice(chat, `[${ws.name}] 任务 ${execution.id}：${execution.result}`, channelId);
          return;
        }
      }
      if (readyNow || ((queued || execution.providerSessionId || execution.forkSessionId) && (await verifiedAgents(ws)).includes(provider))) {
        const launch = await agentLaunch(ws, provider, options, true);
        await this.run(execution, provider, taskPrompt, chat, launch, label, dispatchAttachments);
      } else {
        await this.prepareAndRun(execution, provider, taskPrompt, chat, options, label, dispatchAttachments);
      }
    }).catch(async () => {
      execution.status = 'failed';
      execution.result = '任务准备或状态交付失败';
      for (const input of execution.inputs ?? []) if (['queued', 'delivering'].includes(input.state)) input.state = 'unprocessed';
      await this.persistTask(execution, provider).catch(() => {});
      this.diagnostic('执行状态无法交付主会话');
    }).finally(() => {
      this.background.delete(execution.id);
      if (execution.status !== 'stop_unconfirmed') this.executionRoots.delete(execution.id);
      if (!['paused', 'stop_unconfirmed'].includes(execution.status)) this.executions.delete(execution.id);
    });
    this.background.set(execution.id, work);
    await accepted;
    return { id: execution.id, status: queued ? 'queued' : 'preparing' };
  }

  private async prepareAndRun(
    e: Execution,
    provider: Provider,
    prompt: string,
    chat: string,
    options: string[],
    label: string,
    images: StoredAttachment[] = [],
  ) {
    let preparedLaunch: Awaited<ReturnType<typeof agentLaunch>> | undefined;
    try {
      await this.startup(e.ws, text => { this.progress(text, 'sandbox', e.id); });
      e.controller.signal.throwIfAborted();
      if (!(await verifiedAgents(e.ws)).includes(provider)) {
        throw new Error(`执行 Agent ${provider} 未通过容器验证`);
      }
      preparedLaunch = await agentLaunch(e.ws, provider, options, true);
    } catch (error) {
      await preparedLaunch?.close?.();
      const diagnostic = error instanceof Error ? error.message.split('\n')[0] : String(error);
      e.status = e.controller.signal.aborted ? 'stopped' : 'failed';
      e.result = `沙盒自动启动失败：${diagnostic}`.slice(0, 400);
      await this.persistTask(e, provider).catch(() => this.logEvent('任务终态未能保存', e.id));
      this.logEvent(`执行结束 ${e.status}`, e.id);
      if (this.taskNotice) {
        await this.notice(chat, `[${e.ws.name}] 任务 ${e.id}：${e.result}`, e.channelId).catch(() => {});
      } else {
        await this.enqueue(e.ws, chat, `执行 ${e.id}（${label}） 状态：${e.status}。结果：${e.result}`, undefined, false, [], undefined, e.channelId).catch(() => {});
      }
      return;
    }
    await this.run(e, provider, prompt, chat, preparedLaunch, label, images);
  }

  private async run(
    e: Execution,
    provider: Provider,
    prompt: string,
    chat: string,
    execution: Awaited<ReturnType<typeof agentLaunch>>,
    label: string,
    images: StoredAttachment[] = [],
  ) {
    const pidFile = `/rig-agent/execution-${e.runId}.pid`;
    e.processContainer = execution.launcher.at(-1);
    let outcome = 'completed';
    let blocked = false;
    let lastProgressAt = Date.now();
    let lastStep = '';
    let lastSnapshotAt = 0;
    let visibleOutput = '';
    let streamedOutput = '';
    const outputCircuit = new UnavailableReasoningCircuit();
    let deadline: ReturnType<typeof taskDeadline> | undefined;
    let executionSignal = e.controller.signal;
    let bindingWrite = Promise.resolve();
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const checkOutput = (text: string) => {
      if (e.outputCircuitBreak) return '';
      const tripped = outputCircuit.push(text);
      const clean = text.split('<thinking>[reasoning unavailable]</thinking>').join('').trim();
      if (!tripped) return clean;
      e.outputCircuitBreak = true;
      e.controller.abort(new Error('Repeated unavailable reasoning placeholder'));
      this.logEvent('任务输出熔断：重复推理占位文本达到阈值', e.id);
      return clean;
    };
    const onEvent = (event: Record<string, unknown>) => {
      e.lastEventAt = Date.now();
      const item = event.item as { type?: string; aggregated_output?: unknown } | undefined;
      if (event.type === 'item.completed' && item?.type === 'command_execution' && typeof item.aggregated_output === 'string') {
        blocked ||= executorBlocked(item.aggregated_output);
      }
      const step = agentProgress(event);
      if (step) {
        outputCircuit.reset();
        e.currentStep = step;
        if (e.recentSteps?.[e.recentSteps.length - 1] !== step) {
          e.recentSteps = [...(e.recentSteps ?? []), step].slice(-5);
        }
        const now = Date.now();
        if (step !== lastStep && now - lastProgressAt >= 3000) {
          lastProgressAt = now;
          lastStep = step;
          const line = `[${e.id}] ${step}`;
          this.progress(line, 'task', e.id);
        }
      }
      const rawAnswer = agentText(event);
      const answer = rawAnswer ? rawAnswer.split('<thinking>[reasoning unavailable]</thinking>').join('').trim() : undefined;
      const stageReport = taskStageReport(event);
      const entries = taskOutput(event);
      if (e.outputCircuitBreak) entries.length = 0;
      else for (let i = 0; i < entries.length; i++) entries[i] = entries[i].split('<thinking>[reasoning unavailable]</thinking>').join('').trim();
      if (answer) entries.push(answer);
      if (entries.length) { visibleOutput = appendTaskOutput(visibleOutput, entries); streamedOutput = ''; }
      if (!e.outputCircuitBreak) e.result = (answer ?? e.result).slice(-6000);
      if (step || stageReport || entries.length || Date.now() - lastSnapshotAt >= 1000) {
        lastSnapshotAt = Date.now();
        this.publish({ kind: 'task.state', workspace: e.ws.name, taskId: e.id, status: e.status, attempt: e.attempt, lastEventAt: e.lastEventAt, activity: e.currentStep, output: appendTaskOutput(visibleOutput, [streamedOutput]), ...(stageReport ? { stageReport: { text: stageReport, receivedAt: e.lastEventAt } } : {}) });
      }
    };
    try {
      if (this.setup) throw new Error(this.notReady);
      e.controller.signal.throwIfAborted();
      await execute('docker', ['exec', e.processContainer!, 'sh', '-c', 'command -v setsid >/dev/null && command -v awk >/dev/null && command -v sed >/dev/null && test -x /bin/kill'], { timeout: 5000 }).catch(() => { throw new Error('容器缺少任务控制依赖 setsid、awk 或 /bin/kill；请补齐沙盒依赖后重试'); });
      e.controller.signal.throwIfAborted();
      e.requestedModel = execution.options?.includes('--model') ? execution.options[execution.options.indexOf('--model') + 1] : e.requestedModel;
      e.status = 'running';
      e.startedAt = Date.now();
      const minutes = e.timeoutMinutes ?? taskTimeoutMinutes(this.config.taskTimeoutMinutes);
      if (minutes > 0) {
        e.deadlineAt = e.startedAt + minutes * 60000;
        deadline = taskDeadline(minutes * 60000, () => {
          const text = `[${e.id}] 接近执行总时限（${minutes} 分钟），到期将中断；已有改动不会回滚，不自动重新派发。`;
          this.progress(text, 'task', e.id);
          void this.notice(chat, text, e.channelId).catch(() => {});
        });
        executionSignal = anySignal([e.controller.signal, deadline.signal]);
      }

      lastProgressAt = e.startedAt;
      await this.persistTask(e, provider);
      this.progress(`[${e.id}] 执行 Agent 已启动（${label}）`, 'task', e.id);
      heartbeat = setInterval(() => {
        if (Date.now() - lastProgressAt < 25000) return;
        lastProgressAt = Date.now();
        const elapsed = Math.round((lastProgressAt - (e.startedAt ?? lastProgressAt)) / 1000);
        const since = e.lastEventAt ? ` · 最近事件 ${Math.round((Date.now() - e.lastEventAt) / 1000)} 秒前` : '';
        const msg = `[${e.id}] 执行 Agent 运行中（任务已运行 ${elapsed} 秒）${since}${e.currentStep ? ` · 最近活动：${e.currentStep.replace(/^正在执行[:：]\s*/, '执行命令：')}` : ''}`;
        this.progress(msg, 'task', e.id);
      }, 10000);
      heartbeat.unref?.();
      const signal = executionSignal;
      const launch = [...execution.launcher, 'setsid', '-w', 'sh', '-c',
        "test ! -f \"$1.stop\" || exit 125; born=$(awk '{print $22}' /proc/$$/stat); printf '%s %s\\n' \"$$\" \"$born\" > \"$1\" || exit 1; test ! -f \"$1.stop\" || exit 125; shift; exec \"$@\"", 'rig-execution', pidFile];
      const imageAttachments = images.filter(item => item.kind === 'image');
      const fileAttachments = images.filter(item => item.kind === 'file');
      const finalPrompt = fileAttachments.length
        ? `${prompt}\n附带文件（容器内路径）：${fileAttachments.map(f => `${f.containerPath}${f.name ? ` (${f.name})` : ''}`).join(', ')}`
        : prompt;
      let nextPrompt = finalPrompt;
      let sessionId: string | undefined = e.providerSessionId;
      await e.persistence;
      let activeInputs = claimTaskInputs(e);
      if (activeInputs.length) nextPrompt += `\n用户补充要求：\n${activeInputs.map(input => input.text).join("\n")}`;
      try {
        await this.publishTaskInputs(e);
        for (;;) {
          signal.throwIfAborted();
          e.processStarted = true;
          sessionId = await runAgent({
            provider,
            sessionId: sessionId ?? e.forkSessionId,
            forkSession: !sessionId && !!e.forkSessionId,
            cwd: stateDir(e.ws),
            launcher: launch,
            env: execution.env,
            options: execution.options,
            images: sessionId ? [] : imageAttachments.map(img => ({ path: img.containerPath, hostPath: img.hostPath, mimeType: img.mimeType })),
            prompt: nextPrompt,
            onTextDelta: delta => {
              const clean = checkOutput(delta);
              if (clean && !e.outputCircuitBreak) {
                e.result = `${e.result}${clean}`.slice(-6000);
                streamedOutput = `${streamedOutput}${clean}`.slice(-6000);
                e.lastEventAt = Date.now();
                this.publish({ kind: 'task.state', workspace: e.ws.name, taskId: e.id, status: e.status, attempt: e.attempt,
                  lastEventAt: e.lastEventAt, output: appendTaskOutput(visibleOutput, [streamedOutput]) });
              }
            },
            onModel: model => {
              if (model === e.reportedModel) return;
              e.reportedModel = model;
              bindingWrite = bindingWrite.then(() => this.persistTask(e, provider)).catch(() => this.logEvent('后端模型报告未能保存', e.id));
            },
            onSessionId: id => {
              if (id === e.providerSessionId) return;
              e.providerSessionId = id;
              bindingWrite = bindingWrite.then(() => this.persistTask(e, provider)).catch(() => this.logEvent('后端会话绑定未能保存', e.id));
            },
            signal,
          }, onEvent);
          settleTaskInputs(e, activeInputs.map(input => input.id), 'processed');
          activeInputs = [];
          await this.publishTaskInputs(e);
          if (blocked || executorBlocked(e.result) || this.closing || signal.aborted) break;
          await e.persistence;
          activeInputs = claimTaskInputs(e);
          if (!activeInputs.length) { e.status = 'finishing'; break; }
          await this.publishTaskInputs(e);
          nextPrompt = `用户补充要求（沿用原任务约束）：\n${activeInputs.map(input => input.text).join('\n')}`;
          this.progress(`[${e.id}] 开始处理补充要求`, 'task', e.id);
        }
      } catch (error) {
        settleTaskInputs(e, activeInputs.map(input => input.id), e.pauseRequested ? 'queued' : 'unprocessed');
        throw error;
      }
      executionSignal.throwIfAborted();
      if (blocked || executorBlocked(e.result)) outcome = 'blocked';
    } catch (error) {
      let stopUnconfirmed = false;
      await this.terminateTaskProcess(e).catch(() => { stopUnconfirmed = true; });
      const diagnostic = String(error);
      outcome = executionSignal.aborted ? taskEndReason(executionSignal) : executorBlocked(diagnostic) ? 'blocked' : 'failed';
      if (stopUnconfirmed) outcome = 'stop_unconfirmed';
      const previousResult = e.result;
      e.result = outcome === 'output_blocked' ? `检测到模型连续输出不可用的推理占位文本，已停止本任务；根因尚未确认。${previousResult ? `\n已收到的结果：${previousResult}` : ''}`
        : outcome === 'stop_unconfirmed' ? `容器任务进程退出未确认；请强制停止后再派发。${previousResult ? `\n已收到的结果：${previousResult}` : ''}`
        : outcome === 'timed_out' ? `执行超时：已达到 ${e.timeoutMinutes} 分钟总时限；已执行操作不会回滚，未确认任务完成。${previousResult ? `\n已收到的结果：${previousResult}` : ''}` : outcome === 'cancelled' ? `用户或宿主已请求停止；已执行操作保留。${previousResult ? `\n已收到的结果：${previousResult}` : ''}` : outcome === 'blocked' ? '执行器无法创建所需的命名空间（bwrap）；未确认任务完成' : diagnostic.split('\n')[0].slice(0, 400);
    } finally {
      e.status = 'finishing';
      clearInterval(heartbeat);
      deadline?.close();
      await bindingWrite;
      await execution.close?.().catch(error => this.logEvent(`执行器清理失败：${String(error)}`, e.id));
      clearTimeout(e.timer);
      await e.refresh?.catch(error => this.logEvent(`刷新失败：${String(error)}`, e.id));
      if (outcome !== 'stop_unconfirmed') await execute('docker', ['exec', container(e.ws), 'unlink', pidFile], { timeout: 5000 }).catch(() => {});
      if (outcome === 'cancelled' && e.pauseRequested && e.providerSessionId && !this.closing && !e.outputCircuitBreak) {
        outcome = 'paused';
        e.result = '执行已暂停；已执行的操作不会回滚。';
      }
      if (e.pendingInput && outcome !== 'paused') {
        e.result = `${e.result}\n未完成的补充要求（未自动重试）：\n${e.pendingInput}`;
        e.pendingInput = undefined;
        e.followUp = undefined;
      }
      for (const input of e.inputs ?? []) if (['queued', 'delivering'].includes(input.state) && outcome !== 'paused') input.state = 'unprocessed';
      if (e.stopRequested && outcome === 'completed') outcome = 'cancelled';
      e.status = outcome;
      await this.publishTaskInputs(e).catch(() => this.logEvent('消息终态保存失败', e.id));
      await this.persistTask(e, provider).catch(() => this.logEvent('任务终态未能保存', e.id));
      this.logEvent(`执行结束 ${outcome}`, e.id);
      const notifications: Promise<void>[] = [];
      if (this.taskNotice) {
        const result = e.result || 'Agent 没有返回文本结果';
        const labelByStatus: Record<string, string> = { stop_unconfirmed: '停止未确认，请强制停止后再派发', paused: '已暂停', completed: '执行器已退出（不代表任务已验收）', blocked: '执行受阻', failed: '执行失败', stopped: '已停止', cancelled: '已取消', timed_out: '执行超时（不自动重跑）', output_blocked: '异常输出已熔断（不自动重跑）' };
        try {
          await this.notice(chat, `[${e.ws.name}] 任务 ${e.id}：${labelByStatus[outcome] ?? outcome}。\n${result}${e.refreshStatus ? `\n服务刷新：${e.refreshStatus}` : ''}`, e.channelId);
          if (outcome === 'completed' && e.followUp && !this.closing) {
            notifications.push(this.enqueue(e.ws, chat, `任务 ${e.id} 已完成（回执已发送给用户）。请接力执行原计划的后续步骤（${e.followUp}），不要重复复述原文：\n${result}`, undefined, false, [], undefined, e.channelId));
          }
          if (outcome === 'failed' && !this.closing) {
            notifications.push(this.enqueue(e.ws, chat, `任务 ${e.id} 执行失败（回执已发送给用户）：${result}\n请先核对已落盘改动、真实进程及健康状态，再判断等待、修复或重新派发。遵守上游 Retry-After（如有），不要立即循环重试；不要盲目重做任务、自动回滚用户改动或将失败当作完成。恢复仍失败时汇报阻断，不得无限接力重派。${e.followUp ? `原后续要求仅作背景，未验收前不得按成功路径执行：${e.followUp}` : ''}`, undefined, false, [], undefined, e.channelId));
          }
        } catch {
          this.logEvent('任务结果未能保存到待发送队列', e.id);
          if (!this.closing) notifications.push(this.enqueue(e.ws, chat, `任务 ${e.id} 的直接通知未能保存。状态：${outcome}。结果：${result}`, undefined, false, [], undefined, e.channelId));
        }
      } else {
        notifications.push(this.enqueue(e.ws, chat, `执行 ${e.id}（${label}） 状态：${e.status}。结果：${e.result}。进程退出不代表任务已完成；请根据证据汇报。服务刷新：${e.refreshStatus ?? '无'}。请合并汇报。`, undefined, false, [], undefined, e.channelId));
      }
      await Promise.all(notifications);
    }
  }
}
