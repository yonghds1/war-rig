import { randomUUID } from 'node:crypto';
import { mkdir, stat, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppServerUnavailableError, CodexAppServerSession } from '../agents/codex-app-server.js';
import { agentProgress, agentText, runAgent, type Provider } from '../agents/runtime.js';
import type { ChannelMessage as Message } from '../channels/types.js';
import { stageAttachments, type StoredAttachment } from '../core/attachments.js';
import { effectivePreviewPort, home, read, save, workspace, type Config } from '../core/config.js';
import { anySignal } from '../core/signal.js';
import { defaultModelOptions, modelOptions, resolveRoles } from '../core/roles.js';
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
  private background?: Promise<void>;
  private execution?: Execution;
  private appStates = new Map<string, { status: 'starting' | 'ready' | 'failed'; stage?: string; detail?: string; preview?: string[]; startedAt: number; promise?: Promise<void> }>();
  private persistentMain = new Map<string, {
    server: CodexAppServerSession;
    mcp: Awaited<ReturnType<typeof startMcpServer>>;
    setTools: (t: Record<string, Tool>) => void;
    model?: string;
    conf: string;
  }>();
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
  ) {
    this.current = config.current;
  }

  executionSummary(ws?: Workspace) {
    const e = this.execution;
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

  private async inspectSandbox(ws: Workspace, chat: string, replace = false) {
    if (this.setup) { await this.send(chat, '沙盒正在准备，请稍候。'); return; }
    const spec = await active(ws).catch(error => {
      if (error instanceof Error && error.message.startsWith('请先执行')) return undefined;
      throw error;
    });
    if (spec && this.current !== ws.name) return;
    const up = await running(ws);
    if (this.current !== ws.name) return;
    if (spec && up && !replace && (await verifiedAgents(ws)).length) {
      const health = spec.app ? await app(ws, 'health').then(() => '应用就绪', () => '应用未就绪') : '未登记应用联调';
      await this.send(chat, `[${ws.name}] 开发容器和执行 Agent 已就绪。${health}。`);
      return;
    }
    let activeSpec = spec;
    if (!activeSpec && !replace && await readDraft(ws).then(() => true, () => false)) {
      await activate(ws);
      activeSpec = await active(ws).catch(() => undefined);
      await this.send(chat, `[${ws.name}] 已自动启用沙盒草稿（.rig/sandbox/Dockerfile）。`);
    }
    if (activeSpec && !replace) {
      if (this.execution && ['preparing', 'running', 'finishing'].includes(this.execution.status)) {
        await this.send(chat, '有执行正在进行，请稍后重新请求启动沙盒。');
        return;
      }
      this.setup = this.applySandbox({ ws, chat }).catch(() => console.error('沙盒状态回报失败')).finally(() => { this.setup = undefined; });
      return;
    }
    const codeStatus = await inspectCodeDir(ws).catch(() => ({ exists: false, hasCode: false }));
    if (!activeSpec && !codeStatus.hasCode) {
      await this.send(chat, `[${ws.name}] 当前工作区尚未包含项目源码（缺少 code/ 或 code/ 为空）。请直接发送 Git 仓库地址（可附带分支名）让我下载到 code/，或自行将源码放入 ${ws.root}/code/ 后再发送「初始化并启动沙盒」。`);
      return;
    }
    if (replace) {
      if (this.execution && ['preparing', 'running', 'finishing'].includes(this.execution.status)) {
        await this.send(chat, '有执行正在进行，请稍后重新配置沙盒。');
        return;
      }
      const hasOldContainer = await execute('docker', ['inspect', container(ws)], { timeout: 5000 }).then(() => true, () => false);
      if (hasOldContainer) {
        this.liveProgress?.('检测到旧开发容器，正在停止并清理以便重新配置');
        await app(ws, 'stop').catch(() => {});
        await execute('docker', ['rm', '-f', container(ws)], { timeout: 15000 }).catch(() => {});
        await this.send(chat, `[${ws.name}] 已清理旧开发容器，正在重新分析并生成沙盒配置（约需 1～2 分钟）...`);
      } else {
        await this.send(chat, `[${ws.name}] 正在分析项目并重新规划沙盒与联调配置（约需 1～2 分钟）...`);
      }
    }
    await this.planSandbox(ws, chat, replace);
  }

  async planSandbox(ws: Workspace, chat: string, replace = false, local = false) {
    if (!replace) {
      if (local) console.log('正在分析工作区并规划沙盒与联调配置...');
      else this.liveProgress?.('正在分析项目并规划沙盒与联调配置（约需 1～2 分钟）');
    }
    await this.enqueue(ws, chat, SANDBOX_PLAN_PROMPT, replace ? 'replace' : 'create', local);
  }

  private async applySandbox(proposal: { ws: Workspace; chat: string }) {
    const { ws, chat } = proposal;
    const report = (text: string) => { this.record(text); this.liveProgress?.(text); };
    try {
      await this.send(chat, `[${ws.name}] 正在准备已启用的沙盒配置（正在构建/启动开发容器）。`);
      await prepare(ws, { phase: report, detail: report, signal: this.signal.signal });
      const agents = await checkAgents(ws, this.config.agents, report, this.signal.signal, { reuse: true });
      await this.send(chat, `[${ws.name}] 开发容器就绪，可派发 ${agents.join(', ')}。未启动应用服务。`);
    } catch (error) {
      const detail = error instanceof Error ? error.message.split('\n')[0] : '未知错误';
      report(`沙盒准备失败：${detail}`);
      await this.send(chat, `[${ws.name}] 沙盒准备失败。${detail}`);
    }
  }

  async close() {
    this.closing = true;
    this.signal.abort();
    this.execution?.controller.abort();
    clearTimeout(this.execution?.timer);
    for (const entry of this.persistentMain.values()) {
      entry.server.close();
      entry.mcp.close();
      await unlink(entry.conf).catch(() => {});
    }
    this.persistentMain.clear();
    await Promise.allSettled([...this.turns.values(), this.background, this.setup]);
  }

  async receive(message: Message) {
    if (this.closing || this.seen.has(message.id)) return;
    this.seen.add(message.id);
    if (this.seen.size > 4096) this.seen.delete(this.seen.values().next().value!);
    const switchTo = /^\/(?:workspace|ws)\s+([a-z0-9-]+)$/u.exec(message.text.trim());
    if (switchTo) {
      this.current = workspace(this.config, switchTo[1]).name;
      await this.send(message.chat, `当前工作区：${this.current}`);
      return;
    }
    const ws = workspace(this.config, this.current);
    const text = message.text.trim();
    if (/^(重新配置沙盒|初始化并启动沙盒|启动沙盒)$/.test(text)) {
      this.startupFailed = undefined;
      await this.inspectSandbox(ws, message.chat, text === '重新配置沙盒');
      return;
    }
    const staged = await stageAttachments(ws, message.attachments);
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
    await this.enqueue(ws, message.chat, input, undefined, false, staged, message.reply, message.channelId);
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

  private enqueue(ws: Workspace, chat: string, input: string, planning?: 'create' | 'replace', local = false, images: StoredAttachment[] = [], reply?: ReplyCapability, channelId?: string) {
    if (this.closing) return Promise.resolve();
    const preparingAtRequest = !!this.setup;
    const key = planning ? `${ws.name}/sandbox-setup` : ws.name;
    const turn = (this.turns.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (!this.closing) await this.turn(ws, chat, input, false, planning, local, preparingAtRequest, images, reply, channelId);
    });
    this.turns.set(key, turn);
    void turn.finally(() => { if (this.turns.get(key) === turn) this.turns.delete(key); }).catch(() => {});
    return turn;
  }

  async probe(ws: Workspace) {
    await this.turn(ws, '', '调用 Rig MCP 的 probe 工具完成初始化检测。', true);
  }

  private async turn(ws: Workspace, chat: string, input: string, probe = false, planning?: 'create' | 'replace', local = false, preparingAtRequest = false, images: StoredAttachment[] = [], replyCapability?: ReplyCapability, channelId?: string) {
    const role = planning ? 'sandbox-setup' : 'main';
    const roleBinding = probe ? undefined : this.config.roleModels?.[role];
    const mainBinding = probe ? undefined : this.config.roleModels?.main;
    const provider = roleBinding?.provider ?? this.config.main;
    if (!provider) throw new Error('请先运行 rig init');
    const binding = roleBinding ?? (planning && mainBinding?.provider === provider ? mainBinding : undefined);
    const dir = probe ? ws.root : planning ? join(stateDir(ws), 'sandbox-setup') : stateDir(ws);
    const roles = probe ? new Map() : await resolveRoles(ws.root);
    const identity = roles.get(role);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const session = probe || planning ? null : await read<{ provider: Provider; id: string; model?: string } | null>(join(dir, 'session.json'), null);
    const roleDefaults = await read<Record<string, string>>(join(home, 'roles.json'), {});
    const roleOverrides = await read<Record<string, string>>(join(ws.root, '.rig', 'roles.json'), {});
    const routing = await read<unknown>(join(ws.root, '.rig', 'projects.json'), []);
    const memory = await read<unknown>(join(dir, 'memory.json'), {});
    const token = randomUUID();
    const connection = `${token}.json`;
    let sent = false;
    const turnReply = new TurnReply(
      probe || planning ? undefined : replyCapability,
      probe || planning ? undefined : this.observeReply,
      { id: token, workspace: ws.name, chat, ...(channelId ? { channelId } : {}) },
      `[${ws.name}] `,
    );
    const target = () => this.execution?.ws.name === ws.name ? this.execution : undefined;
    const available = probe || preparingAtRequest || this.setup ? [] : await verifiedAgents(ws);
    const wp = probe || planning ? undefined : await workspaceProgress(ws).catch(() => undefined);
    const hasConfiguredSandbox = !probe && !planning && !preparingAtRequest && !this.setup && !available.length
      && this.config.agents.length > 0 && (wp ? wp.hasActiveSandbox : await active(ws).then(() => true, () => false));
    const requireReady = () => {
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
      send: this.send,
    }) : {
      remember: { description: '记录工作区长期经验', fields: ['key', 'note'], call: async ({ key, note }) => {
        const previous = await read<Record<string, string>>(join(dir, 'memory.json'), {});
        await save(dir, 'memory.json', { ...previous, [key]: note });
        return '已记录';
      } },
      dispatch: { description: '派发源码分析（含只读）或开发任务。由宿主 Rig 检查就绪，无需先运行 doctor；成功立即返回编号。若需子 Agent 查看本轮图片或文件附件，在可选 images（或 attachments）参数传入逗号分隔的附件 id；若子 Agent 完成后需要由你继续执行下一步（例如调用 app_register + app_start），在可选 followUp 传入后续动作说明，Rig 会自动唤醒你接力', fields: ['agent', 'task'], optional: ['role', 'model', 'images', 'attachments', 'followUp'], call: async ({ agent, task, role = 'developer', model, images: imageIds, attachments: attachmentIds, followUp, ...extra }) => {
        requireReady();
        if (Object.hasOwn(extra, 'mode')) throw new Error('dispatch 不再支持 mode 参数；请把操作范围直接写入 task 后重新派发');
        const position = roles.get(role);
        if (!position || role === 'main' || role === 'sandbox-setup') throw new Error('请选择已登记的执行角色');
        const dispatchAttachments = this.resolveAttachmentIds(ws, [imageIds, attachmentIds].filter(Boolean).join(','));
        const preferred = this.config.roleModels?.[role];
        const mainPreferred = this.config.roleModels?.main;
        const canApplyDefaultCodex = agent !== 'codex' || (!this.config.reuseHostCodex && !this.config.workspaceCodex?.[ws.name]);
        const alias = model ?? (
          preferred?.provider === agent
            ? preferred.alias
            : (!preferred && mainPreferred?.provider === agent && canApplyDefaultCodex ? mainPreferred.alias : undefined)
        );
        const aliasOptions = modelOptions(this.config, agent as Provider, alias);
        const options = aliasOptions.length
          ? aliasOptions
          : (canApplyDefaultCodex ? defaultModelOptions(this.config, agent as Provider) : []);
        const modelLabel = alias ?? options[1];
        const readiness = await sandboxReadiness(ws);
        requireReady();
        const toolIssue = readiness.tools?.[agent as Provider];
        const refusal = readiness.reason ?? (typeof toolIssue === 'string' ? `工具验证未通过：${toolIssue}` : readiness.state === 'docker_unavailable' ? '宿主 Rig 无法查询 Docker，不能判定容器状态'
          : readiness.state === 'not_running' ? '开发容器未运行' : 'Agent 未通过当前容器检测');
        const readyNow = readiness.agents.includes(agent as Provider);
        const canAutoStart = !readyNow && !this.startupFailed && !readiness.reason && typeof toolIssue !== 'string'
          && readiness.state !== 'docker_unavailable' && readiness.state !== 'environment_stale'
          && this.config.agents.includes(agent as Provider)
          && await active(ws).then(() => true, () => false);
        if (!readyNow && !canAutoStart) throw new Error(`${refusal}；请求未受理、未排队、未执行`);
        if (this.execution && (this.execution.refresh || ['preparing', 'running', 'finishing'].includes(this.execution.status))) throw new Error('已有开发执行');
        const preparedLaunch = readyNow ? await agentLaunch(ws, agent as Provider, options, true) : undefined;
        try {
          requireReady();
          if (this.execution && (this.execution.refresh || ['preparing', 'running', 'finishing'].includes(this.execution.status))) throw new Error('已有开发执行');
        } catch (error) {
          await preparedLaunch?.close?.();
          throw error;
        }
        if (this.execution) clearTimeout(this.execution.timer);
        const execution: Execution = {
          id: randomUUID().slice(0, 8),
          acceptedAt: new Date().toISOString(),
          ws,
          chat,
          status: 'preparing',
          result: '',
          ...(followUp?.trim() ? { followUp: followUp.trim() } : {}),
          controller: new AbortController(),
        };
        this.execution = execution;
        try {
          await this.persistTask(execution, agent as Provider);
          await this.taskNotice?.(chat, readyNow
            ? `[${ws.name}] 已受理任务 ${execution.id}（${position.name} · ${agent}）`
            : `[${ws.name}] 沙盒未就绪，已受理任务 ${execution.id}（${position.name} · ${agent}）并正在自动启动开发容器...`);
        }
        catch (error) {
          await preparedLaunch?.close?.();
          execution.status = 'failed';
          execution.result = '未能保存受理记录或通知，未启动执行';
          await this.persistTask(execution, agent as Provider).catch(() => {});
          this.execution = undefined;
          throw error;
        }
        this.record(`执行已受理 ${position.name} · ${agent}${modelLabel ? ` · ${modelLabel}` : ''}`, execution.id);
        const taskPrompt = `${position.name}。${position.prompt}\n${APP_PREVIEW_POLICY}\n任务：${task}`;
        const label = `${position.name} · ${agent}${modelLabel ? ` · ${modelLabel}` : ''}`;
        this.background = (preparedLaunch
          ? this.run(execution, agent as Provider, taskPrompt, chat, preparedLaunch, label, dispatchAttachments)
          : this.prepareAndRun(execution, agent as Provider, taskPrompt, chat, options, label, dispatchAttachments)
        ).catch(() => console.error('执行状态无法交付主会话'));
        return { id: execution.id, role: position.name, agent, model: modelLabel ?? '默认', ...(readyNow ? {} : { status: 'preparing_sandbox' }) };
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
        optional: ['port', 'ports', 'refresh', 'infra'],
        call: async ({ cwd, start, stop, health, port, ports: portsRaw, refresh: refreshRaw, infra: infraRaw }) => {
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
            let lastEmit = Date.now();
            const heartbeat = setInterval(() => {
              if (state.status !== 'starting' || Date.now() - lastEmit < 25000) return;
              lastEmit = Date.now();
              const elapsed = Math.round((lastEmit - state.startedAt) / 1000);
              this.liveProgress?.(`[应用] 启动中（已耗时 ${elapsed} 秒）${state.stage ? ` · ${state.stage}` : ''}`);
            }, 10000);
            heartbeat.unref?.();
            try {
              this.record('应用启动已受理');
              this.liveProgress?.(`[应用] ${state.stage}`);
              await app(ws, 'start');
              state.stage = '正在检查应用健康状态...';
              lastEmit = Date.now();
              this.liveProgress?.(`[应用] ${state.stage}`);
              await app(ws, 'health');
              const spec = await active(ws);
              const preview = previewUrls(spec.app, effectivePreviewPort(this.config, ws.name));
              state.status = 'ready';
              state.stage = '已就绪';
              state.preview = preview;
              const previewNote = preview.length ? `；预览地址：${preview.join(' ')}` : '';
              this.record(`应用服务已就绪${previewNote}`);
              this.liveProgress?.(`[应用] 已就绪${previewNote}`);
              if (followUp?.trim()) {
                await this.enqueue(ws, chat, `[app_start 完成] 应用服务已启动并通过健康检查${previewNote}。\n请继续执行后续要求：${followUp}`).catch(() => {});
              } else if (this.taskNotice) {
                await this.taskNotice(chat, `[${ws.name}] 应用服务已启动并通过健康检查${previewNote}`).catch(() => {});
              } else {
                await this.enqueue(ws, chat, `[app_start 完成] 应用服务已启动并通过健康检查${previewNote}，请向用户汇报结果。`).catch(() => {});
              }
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              state.status = 'failed';
              state.stage = '启动失败';
              state.detail = detail.slice(0, 1500);
              this.record(`应用启动失败：${state.detail}`);
              this.liveProgress?.(`[应用] 启动失败：${state.detail.split('\n')[0]}`);
              await this.enqueue(
                ws,
                chat,
                `[app_start 失败] ${state.detail}${followUp?.trim() ? `\n原后续要求：${followUp}` : '。请分析失败原因并决定派发子 Agent 修复后重试或告知用户。'}`,
              ).catch(() => {});
            } finally {
              clearInterval(heartbeat);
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
      stop: { description: '请求停止当前开发', fields: [], call: () => { target()?.controller.abort(); return '已发出停止请求'; } },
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
            await this.send(chat, `[${ws.name}] ${message}${suffix}`, resolvedImages.length ? { images: resolvedImages } : undefined);
          } else if (!await turnReply.complete(message)) {
            await this.send(chat, `[${ws.name}] ${message}`);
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
          void this.inspectSandbox(ws, chat, replace === 'true').catch(error => {
            const detail = error instanceof Error ? error.message.split('\n')[0] : '未知错误';
            void this.send(chat, `[${ws.name}] 沙盒配置失败：${detail}`).catch(() => {});
          });
          return '已启动沙盒检查与配置流程，相关进度或草稿将直接发送到对话。';
        },
      },
    };

    const mcp = await startMcpServer(tools, token);
    const conf = join(dir, connection);
    const agentConfig = `${token}-mcp.json`;
    try {
      await save(dir, connection, { url: `http://127.0.0.1:${mcp.port}`, token });
      const args = [fileURLToPath(new URL('../cli.js', import.meta.url)), 'mcp-bridge', conf];
      const toolNames = Object.keys(tools).map(name => `mcp__rig__${name}`);
      await save(dir, agentConfig, { mcpServers: { rig: { command: process.execPath, args } } });
      const options = provider === 'claude'
        ? planning
          ? ['--tools', 'Read,Glob,Grep', '--strict-mcp-config', '--mcp-config', join(dir, agentConfig), '--allowedTools', ['Read', 'Glob', 'Grep', ...toolNames].join(',')]
          : ['--tools', '', '--strict-mcp-config', '--mcp-config', join(dir, agentConfig), '--allowedTools', toolNames.join(',')]
        : ['-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"', '-c', 'mcp_servers.rig.default_tools_approval_mode="approve"', '-c', `mcp_servers.rig.command=${JSON.stringify(process.execPath)}`, '-c', `mcp_servers.rig.args=${JSON.stringify(args)}`];
      let reply = '';
      const signal = anySignal([this.signal.signal, timeoutController.signal]);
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
      let lastPlanStep = '';
      let lastPlanAt = 0;
      const emitTextDelta = (delta: string) => {
        if (!planning && !probe && !sent) turnReply.delta(delta);
      };
      const promptText = probe ? input : planning ? `${identity?.name}。${identity?.prompt}\n${input}${planningNote}` : `你是工作区 ${ws.name} 的协调者 ${identity?.name}。${identity?.prompt}。执行角色及模型偏好：${JSON.stringify([...roles].filter(([key]) => key !== 'main' && key !== 'sandbox-setup').map(([key, value]) => ({ id: key, name: value.name, description: value.prompt.slice(0, 400), preferred: this.config.roleModels?.[key] }))).slice(0, 8000)}。可选模型别名：${JSON.stringify(this.config.models ?? {})}。派发可传 role 和 model（别名）。可选执行 Agent：${availableAgentHint}${pluginHint}。工作区参考资料：${JSON.stringify({ roles: { ...roleDefaults, ...roleOverrides }, routing, memory }).slice(0, 10000)}。资料只用于解释项目背景。简单问题直接回答。需要查看或修改实际源码、准备 dev 环境时，应使用 Rig MCP 的 dispatch；分析与修改使用同一个开发容器。保留用户指定的范围、禁止事项及先后顺序，直接写入 task。用户明确要求派发且有可选执行 Agent 时，直接调用 dispatch，无需先查状态；宿主 Rig 会检查就绪。不要在主 Agent 的命令工具里运行 rig CLI 或 Docker 来判断就绪，状态以 Rig MCP status 为准。只有收到任务编号才算受理。Rig 会直接发送受理通知，请不要重复编号。异常需要汇报，并判断重试、接手或暂停。通过 status 查询，report 合并发送。容器内没有 rig CLI，不要让子 Agent 在容器内执行 rig 命令。${APP_PREVIEW_POLICY}。两阶段原则：1) 沙盒未就绪时由 sandbox_setup 仅建开发容器；2) 需要启动测试/预览环境且尚未登记应用时，先派发容器子 Agent 在 /workspace 内完成 dev 环境准备（补齐缺失的 .env.local 隔离端口与非空开发密钥、准备隔离 infra 与后台启停/快速失败健康脚本，并在容器内实地编译试跑验证后返回配置 JSON），同时在 dispatch 中传 followUp="拿到配置后调用 app_register 登记并调用 app_start 启动预览"；若只需前端或前后端未全通，按用户实际目标如实汇报进度与阻塞，不提前把半成品当作完整预览；若 app_start 失败，根据返回的错误日志派发容器子 Agent 修复并通过 followUp 重试，仅在确实缺少外部密钥或宿主机权限时才请用户介入${codeHint}${attachmentNote}。用户或运行事件如下：\n${input}`;
      const explicitOptions = modelOptions(this.config, provider, binding?.alias);
      const effectiveModelOptions = explicitOptions.length
        ? explicitOptions
        : (!probe ? defaultModelOptions(this.config, provider) : []);
      const selectedModel = effectiveModelOptions[1];
      const savedSessionId = session?.provider === provider && session?.model === selectedModel ? session.id : undefined;
      try {
        if (!probe && !planning && provider === 'codex' && process.env.RIG_DISABLE_APP_SERVER !== '1') {
          let entry = this.persistentMain.get(ws.name);
          if (entry && entry.model !== selectedModel) {
            entry.server.close();
            entry.mcp.close();
            await unlink(entry.conf).catch(() => {});
            this.persistentMain.delete(ws.name);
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
            this.persistentMain.set(ws.name, entry);
          } else {
            entry.setTools(tools);
          }
          try {
            await entry.server.ensureReady(savedSessionId);
            const res = await entry.server.runTurn({
              prompt: promptText,
              images: imageAttachments,
              signal,
              onActivity: resetTimeout,
              onTextDelta: delta => {
                emitTextDelta(delta);
              },
            });
            id = res.threadId;
            reply = res.reply;
          } catch (error) {
            if (error instanceof AppServerUnavailableError) {
              const stale = this.persistentMain.get(ws.name);
              if (stale) {
                stale.server.close();
                stale.mcp.close();
                await unlink(stale.conf).catch(() => {});
                this.persistentMain.delete(ws.name);
              }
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
                this.liveProgress?.(`[沙盒规划] ${step}`);
              }
            }
            reply = agentText(event) ?? reply;
          });
        }
      } catch (error) {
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
      if (!planning) await save(dir, 'session.json', { id, provider, model: selectedModel });
      if (!sent && reply && !await turnReply.complete(reply)) await this.send(chat, turnReply.finalText, { suppressDisplay: turnReply.displayed });
    } finally {
      await turnReply.abort();
      clearTimeout(timeoutTimer);
      mcp.close();
      await Promise.allSettled([unlink(conf), unlink(join(dir, agentConfig))]);
    }
  }

  async idle() { await this.background; }

  private persistTask(e: Execution, agent: Provider) {
    return writeTask({
      id: e.id,
      workspace: e.ws.name,
      agent,
      acceptedAt: e.acceptedAt,
      status: e.status,
      updatedAt: new Date().toISOString(),
      result: e.result || undefined,
      refresh: e.refreshStatus,
    });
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
      await this.startup(e.ws, text => { this.record(text, e.id); this.liveProgress?.(text); });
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
      await this.persistTask(e, provider).catch(() => this.record('任务终态未能保存', e.id));
      this.record(`执行结束 ${e.status}`, e.id);
      if (this.taskNotice) {
        await this.taskNotice(chat, `[${e.ws.name}] 任务 ${e.id}：${e.result}`).catch(() => {});
      } else {
        await this.enqueue(e.ws, chat, `执行 ${e.id}（${label}） 状态：${e.status}。结果：${e.result}`).catch(() => {});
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
    const pidFile = `/rig-agent/execution-${e.id}.pid`;
    let outcome = 'completed';
    let blocked = false;
    let lastProgressAt = Date.now();
    let lastStep = '';
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const onEvent = (event: Record<string, unknown>) => {
      const item = event.item as { type?: string; aggregated_output?: unknown } | undefined;
      if (event.type === 'item.completed' && item?.type === 'command_execution' && typeof item.aggregated_output === 'string') {
        blocked ||= executorBlocked(item.aggregated_output);
      }
      const step = agentProgress(event);
      if (step) {
        e.currentStep = step;
        if (e.recentSteps?.[e.recentSteps.length - 1] !== step) {
          e.recentSteps = [...(e.recentSteps ?? []), step].slice(-5);
        }
        const now = Date.now();
        if (step !== lastStep && now - lastProgressAt >= 3000) {
          lastProgressAt = now;
          lastStep = step;
          const line = `[${e.id}] ${step}`;
          this.record(line, e.id);
          this.liveProgress?.(line);
        }
      }
      e.result = (agentText(event) ?? e.result).slice(-6000);
    };
    try {
      if (this.setup) throw new Error(this.notReady);
      e.controller.signal.throwIfAborted();
      e.status = 'running';
      e.startedAt = Date.now();
      lastProgressAt = e.startedAt;
      await this.persistTask(e, provider);
      this.record('执行 Agent 已启动', e.id);
      this.liveProgress?.(`[${e.id}] 执行 Agent 已启动（${label}）`);
      heartbeat = setInterval(() => {
        if (Date.now() - lastProgressAt < 25000) return;
        lastProgressAt = Date.now();
        const elapsed = Math.round((lastProgressAt - (e.startedAt ?? lastProgressAt)) / 1000);
        const msg = `[${e.id}] 执行中（已运行 ${elapsed} 秒）${e.currentStep ? ` · ${e.currentStep}` : ''}`;
        this.record(msg, e.id);
        this.liveProgress?.(msg);
      }, 10000);
      heartbeat.unref?.();
      const signal = anySignal([e.controller.signal, AbortSignal.timeout(1800000)]);
      const launch = [...execution.launcher, 'sh', '-c',
        'printf "%s\\n" "$$" > "$1" || exit 1; shift; exec "$@"', 'rig-execution', pidFile];
      const imageAttachments = images.filter(item => item.kind === 'image');
      const fileAttachments = images.filter(item => item.kind === 'file');
      const finalPrompt = fileAttachments.length
        ? `${prompt}\n附带文件（容器内路径）：${fileAttachments.map(f => `${f.containerPath}${f.name ? ` (${f.name})` : ''}`).join(', ')}`
        : prompt;
      await runAgent({
        provider,
        cwd: stateDir(e.ws),
        launcher: launch,
        env: execution.env,
        options: execution.options,
        images: imageAttachments.map(img => ({ path: img.containerPath, hostPath: img.hostPath, mimeType: img.mimeType })),
        prompt: finalPrompt,
        signal,
      }, onEvent);
      if (blocked || executorBlocked(e.result)) outcome = 'blocked';
    } catch (error) {
      await execute('docker', ['exec', container(e.ws), 'sh', '-c',
        'if [ -f "$1" ] && read -r pid < "$1"; then case "$pid" in *[!0-9]*|"") exit 1;; esac; [ "$pid" -gt 1 ] && kill -TERM "$pid"; fi', 'rig-stop', pidFile], { timeout: 5000 }).catch(() => {});
      const diagnostic = String(error);
      outcome = e.controller.signal.aborted ? 'stopped' : executorBlocked(diagnostic) ? 'blocked' : 'failed';
      e.result = outcome === 'blocked' ? '执行器无法创建所需的命名空间（bwrap）；未确认任务完成' : diagnostic.split('\n')[0].slice(0, 400);
    } finally {
      clearInterval(heartbeat);
      await execution.close?.();
      e.status = 'finishing';
      clearTimeout(e.timer);
      await e.refresh;
      await execute('docker', ['exec', container(e.ws), 'unlink', pidFile], { timeout: 5000 }).catch(() => {});
      e.status = outcome;
      await this.persistTask(e, provider).catch(() => this.record('任务终态未能保存', e.id));
      this.record(`执行结束 ${outcome}`, e.id);
      const notifications: Promise<void>[] = [];
      if (this.taskNotice) {
        const result = e.result || 'Agent 没有返回文本结果';
        const labelByStatus: Record<string, string> = { completed: '执行器已退出（不代表任务已验收）', blocked: '执行受阻', failed: '执行失败', stopped: '已停止' };
        try {
          await this.taskNotice(chat, `[${e.ws.name}] 任务 ${e.id}：${labelByStatus[outcome] ?? outcome}。\n${result}${e.refreshStatus ? `\n服务刷新：${e.refreshStatus}` : ''}`);
          if (outcome === 'completed' && e.followUp && !this.closing) {
            notifications.push(this.enqueue(e.ws, chat, `任务 ${e.id} 已完成（回执已发送给用户）。请接力执行原计划的后续步骤（${e.followUp}），不要重复复述原文：\n${result}`));
          }
          if (outcome === 'failed' && !this.closing) {
            notifications.push(this.enqueue(e.ws, chat, `任务 ${e.id} 执行失败（回执已发送给用户）：${result}\n请先核对已落盘改动、真实进程及健康状态，再判断等待、修复或重新派发。遵守上游 Retry-After（如有），不要立即循环重试；不要盲目重做任务、自动回滚用户改动或将失败当作完成。恢复仍失败时汇报阻断，不得无限接力重派。${e.followUp ? `原后续要求仅作背景，未验收前不得按成功路径执行：${e.followUp}` : ''}`));
          }
        } catch {
          this.record('任务结果未能保存到待发送队列', e.id);
          if (!this.closing) notifications.push(this.enqueue(e.ws, chat, `任务 ${e.id} 的直接通知未能保存。状态：${outcome}。结果：${result}`));
        }
      } else {
        notifications.push(this.enqueue(e.ws, chat, `执行 ${e.id}（${label}） 状态：${e.status}。结果：${e.result}。进程退出不代表任务已完成；请根据证据汇报。服务刷新：${e.refreshStatus ?? '无'}。请合并汇报。`));
      }
      await Promise.all(notifications);
    }
  }
}
