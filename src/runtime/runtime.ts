import { randomUUID } from 'node:crypto';
import { mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentText, runAgent, type Provider } from '../agents/runtime.js';
import type { Message } from '../channels/wecom/client.js';
import { stageAttachments, type StoredAttachment } from '../core/attachments.js';
import { effectivePreviewPort, home, read, save, workspace, type Config } from '../core/config.js';
import { modelOptions, resolveRoles } from '../core/roles.js';
import { writeTask } from '../core/tasks.js';
import {
  active,
  agentLaunch,
  app,
  checkAgents,
  container,
  execute,
  prepare,
  previewUrls,
  refresh,
  registerApplication,
  running,
  sandboxReadiness,
  stateDir,
  verifiedAgents,
  type Workspace,
} from '../sandbox/index.js';
import { startMcpServer } from './mcp-server.js';
import { createSandboxPlanningTools, SANDBOX_PLAN_PROMPT } from './sandbox-tools.js';
import type { Execution, Send, Tool } from './types.js';

function executorBlocked(text: string) {
  return /bwrap:[^\n]*(?:permission|namespace)|No permissions to create a new namespace/i.test(text);
}

export class Runtime {
  private current?: string;
  private greeted = false;
  private setup?: Promise<void>;
  private startupFailed?: string;
  private readonly notReady = '沙盒正在准备，只能与主 Agent 对话；开发请求未受理、未排队、未执行，请就绪后重新提出';
  private waiters = new Map<string, { ws: Workspace; chat: string; task: string }>();
  private attachments = new Map<string, Map<string, StoredAttachment>>();
  private background?: Promise<void>;
  private execution?: Execution;
  private turns = new Map<string, Promise<void>>();
  private seen = new Set<string>();
  private closing = false;
  private signal = new AbortController();

  constructor(
    private config: Config,
    private send: Send,
    private record = (_event: string, _task?: string) => {},
    private taskNotice?: Send,
  ) {
    this.current = config.current;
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
    if (spec && !replace) {
      if (this.execution && ['preparing', 'running', 'finishing'].includes(this.execution.status)) {
        await this.send(chat, '有执行正在进行，请稍后重新请求启动沙盒。');
        return;
      }
      this.setup = this.applySandbox({ ws, chat }).catch(() => console.error('沙盒状态回报失败')).finally(() => { this.setup = undefined; });
      return;
    }
    await this.planSandbox(ws, chat, replace);
  }

  async planSandbox(ws: Workspace, chat: string, replace = false, local = false) {
    await this.enqueue(ws, chat, SANDBOX_PLAN_PROMPT, replace ? 'replace' : 'create', local);
  }

  private async applySandbox(proposal: { ws: Workspace; chat: string }) {
    const { ws, chat } = proposal;
    try {
      await this.send(chat, `[${ws.name}] 正在准备已启用的沙盒配置。`);
      await prepare(ws);
      const agents = await checkAgents(ws, this.config.agents);
      await this.send(chat, `[${ws.name}] 开发容器就绪，可派发 ${agents.join(', ')}。未启动应用服务。`);
    } catch (error) {
      const detail = error instanceof Error ? error.message.split('\n')[0] : '未知错误';
      await this.send(chat, `[${ws.name}] 沙盒准备失败。${detail}`);
    }
  }

  async close() {
    this.closing = true;
    this.signal.abort();
    this.execution?.controller.abort();
    clearTimeout(this.execution?.timer);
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
    await this.enqueue(ws, message.chat, input, undefined, false, staged);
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

  private enqueue(ws: Workspace, chat: string, input: string, planning?: 'create' | 'replace', local = false, images: StoredAttachment[] = []) {
    if (this.closing) return Promise.resolve();
    const preparingAtRequest = !!this.setup;
    const key = planning ? `${ws.name}/sandbox-setup` : ws.name;
    const turn = (this.turns.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (!this.closing) await this.turn(ws, chat, input, false, planning, local, preparingAtRequest, images);
    });
    this.turns.set(key, turn);
    void turn.finally(() => { if (this.turns.get(key) === turn) this.turns.delete(key); }).catch(() => {});
    return turn;
  }

  async probe(ws: Workspace) {
    await this.turn(ws, '', '调用 Rig MCP 的 probe 工具完成初始化检测。', true);
  }

  private async turn(ws: Workspace, chat: string, input: string, probe = false, planning?: 'create' | 'replace', local = false, preparingAtRequest = false, images: StoredAttachment[] = []) {
    const role = planning ? 'sandbox-setup' : 'main';
    const binding = probe ? undefined : this.config.roleModels?.[role];
    const provider = binding?.provider ?? this.config.main;
    if (!provider) throw new Error('请先运行 rig init');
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
    const target = () => this.execution?.ws.name === ws.name ? this.execution : undefined;
    const available = probe || preparingAtRequest || this.setup ? [] : await verifiedAgents(ws);
    const hasConfiguredSandbox = !probe && !planning && !preparingAtRequest && !this.setup && !available.length
      && this.config.agents.length > 0 && await active(ws).then(() => true, () => false);
    const requireReady = () => {
      if (this.closing) throw new Error('Rig 正在关闭；请求未受理');
      if (preparingAtRequest || this.setup) throw new Error(this.notReady);
    };
    let called = false;
    const tools: Record<string, Tool> = probe ? {
      probe: { description: '验证 Rig MCP 连通性', fields: [], call: () => { called = true; return 'RIG_OK'; } },
    } : planning ? createSandboxPlanningTools({
      ws,
      chat,
      local,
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
      defer: { description: '登记待办，执行名额释放后通知主会话重新派发', fields: ['task'], call: ({ task }) => {
        requireReady();
        if (!this.execution || !['preparing', 'running', 'finishing'].includes(this.execution.status)) throw new Error('执行名额空闲，请直接派发');
        const id = randomUUID();
        this.waiters.set(id, { ws, chat, task });
        return id;
      } },
      dispatch: { description: '派发源码分析（含只读）或开发任务。由宿主 Rig 检查就绪，无需先运行 doctor；成功立即返回编号。若需子 Agent 查看本轮图片或文件附件，在可选 images（或 attachments）参数传入逗号分隔的附件 id', fields: ['agent', 'task'], optional: ['role', 'model', 'images', 'attachments'], call: async ({ agent, task, role = 'developer', model, images: imageIds, attachments: attachmentIds, ...extra }) => {
        requireReady();
        if (Object.hasOwn(extra, 'mode')) throw new Error('dispatch 不再支持 mode 参数；请把操作范围直接写入 task 后重新派发');
        const position = roles.get(role);
        if (!position || role === 'main' || role === 'sandbox-setup') throw new Error('请选择已登记的执行角色');
        const dispatchAttachments = this.resolveAttachmentIds(ws, [imageIds, attachmentIds].filter(Boolean).join(','));
        const preferred = this.config.roleModels?.[role];
        const alias = model ?? (preferred?.provider === agent ? preferred.alias : undefined);
        const options = modelOptions(this.config, agent as Provider, alias);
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
        const execution: Execution = { id: randomUUID().slice(0, 8), acceptedAt: new Date().toISOString(), ws, chat, status: 'preparing', result: '', controller: new AbortController() };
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
        this.record(`执行已受理 ${position.name} · ${agent}${alias ? ` · ${alias}` : ''}`, execution.id);
        const taskPrompt = `${position.name}。${position.prompt}\n任务：${task}`;
        const label = `${position.name} · ${agent}${alias ? ` · ${alias}` : ''}`;
        this.background = (preparedLaunch
          ? this.run(execution, agent as Provider, taskPrompt, chat, preparedLaunch, label, dispatchAttachments)
          : this.prepareAndRun(execution, agent as Provider, taskPrompt, chat, options, label, dispatchAttachments)
        ).catch(() => console.error('执行状态无法交付主会话'));
        return { id: execution.id, role: position.name, agent, model: alias ?? '默认', ...(readyNow ? {} : { status: 'preparing_sandbox' }) };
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
        description: '登记并启用当前工作区的容器内应用服务配置（由宿主直接写入并校验，无需在容器内运行 rig 命令）。start/stop/health 须为 JSON 字符串数组，cwd 须位于 code/ 下',
        fields: ['cwd', 'start', 'stop', 'health'],
        optional: ['port', 'refresh'],
        call: async ({ cwd, start, stop, health, port, refresh: refreshRaw }) => {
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
          const application = {
            cwd,
            start: parseCmd('start', start),
            stop: parseCmd('stop', stop),
            health: parseCmd('health', health),
            ...(port !== undefined ? { port: Number(port) } : {}),
            ...(refreshRaw !== undefined ? { refresh: JSON.parse(refreshRaw) as Record<string, string[]> } : {}),
          };
          await registerApplication(ws, application);
          const preview = previewUrls(application, effectivePreviewPort(this.config, ws.name));
          return { status: 'activated', ...(preview.length ? { preview } : {}) };
        },
      },
      app_start: {
        description: '启动当前工作区已登记的应用服务并检查健康状态，返回本机预览地址（由宿主直接执行，无需派发子 Agent）',
        fields: [],
        call: async () => {
          requireReady();
          const spec = await active(ws);
          if (!spec.app) throw new Error('未配置应用服务，请先登记 dev/app.json 并执行 rig workspace app-activate');
          await app(ws, 'start');
          await app(ws, 'health');
          const preview = previewUrls(spec.app, effectivePreviewPort(this.config, ws.name));
          return { status: 'ready', ...(preview.length ? { preview } : {}) };
        },
      },
      app_stop: {
        description: '停止当前工作区已登记的应用服务',
        fields: [],
        call: async () => {
          requireReady();
          await app(ws, 'stop');
          return { status: 'stopped' };
        },
      },
      status: { description: '由宿主 Rig 查询沙盒状态和当前任务进度。无任务不等于沙盒未就绪', fields: [], call: async () => {
        const sandbox = this.setup ? { state: 'preparing', agents: [] } : await sandboxReadiness(ws);
        const e = target();
        return { sandbox, status: e?.status ?? 'idle', ...(e && { id: e.id, result: e.result, refresh: e.refreshStatus }) };
      } },
      stop: { description: '请求停止当前开发', fields: [], call: () => { target()?.controller.abort(); return '已发出停止请求'; } },
      report: { description: '向原对话发送一条合并消息', fields: ['message'], call: async ({ message }) => {
        await this.send(chat, `[${ws.name}] ${message}`); sent = true; return '已发送';
      } },
      schedule: { description: `预约 ${this.config.progressMinutes ?? 5} 分钟后醒来查询执行并汇报`, fields: [], call: () => {
        const e = target();
        if (!e || !['preparing', 'running'].includes(e.status)) return '无正在运行的执行';
        clearTimeout(e.timer);
        e.timer = setTimeout(() => { void this.enqueue(ws, e.chat, '定时事件，请查询执行进度并合并汇报。').catch(() => {}); }, (this.config.progressMinutes ?? 5) * 60000);
        return '已预约';
      } },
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
        ? ['--tools', '', '--strict-mcp-config', '--mcp-config', join(dir, agentConfig), '--allowedTools', toolNames.join(',')]
        : ['-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"', '-c', 'mcp_servers.rig.default_tools_approval_mode="approve"', '-c', `mcp_servers.rig.command=${JSON.stringify(process.execPath)}`, '-c', `mcp_servers.rig.args=${JSON.stringify(args)}`];
      let reply = '';
      const timeout = AbortSignal.timeout(probe ? 45000 : 180000);
      const signal = AbortSignal.any([this.signal.signal, timeout]);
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
      const planningNote = planning
        ? (previewPort
          ? `\n宿主机已配置本机预览端口 ${previewPort}。若应用可在开发容器内提供 HTTP 服务，在提交可选 application JSON 时可附带 "port": <容器内实际监听端口>（容器内服务需监听 0.0.0.0），由宿主机映射到 127.0.0.1:${previewPort}。`
          : '\n宿主机当前未配置本机预览端口，无需在 application JSON 中配置端口映射。')
        : '';
      let id: string;
      try {
        id = await runAgent({
          provider,
          cwd: dir,
          env,
          images: imageAttachments.map(img => ({ path: img.hostPath, hostPath: img.hostPath, mimeType: img.mimeType })),
          sessionId: session?.provider === provider && session?.model === modelOptions(this.config, provider, binding?.alias)[1] ? session.id : undefined,
          options: [...options, ...modelOptions(this.config, provider, binding?.alias)],
          signal,
          prompt: probe ? input : planning ? `${identity?.name}。${identity?.prompt}\n${input}${planningNote}` : `你是工作区 ${ws.name} 的协调者 ${identity?.name}。${identity?.prompt}。执行角色及模型偏好：${JSON.stringify([...roles].filter(([key]) => key !== 'main' && key !== 'sandbox-setup').map(([key, value]) => ({ id: key, name: value.name, description: value.prompt.slice(0, 400), preferred: this.config.roleModels?.[key] }))).slice(0, 8000)}。可选模型别名：${JSON.stringify(this.config.models ?? {})}。派发可传 role 和 model（别名）。可选执行 Agent：${availableAgentHint}。工作区参考资料：${JSON.stringify({ roles: { ...roleDefaults, ...roleOverrides }, routing, memory }).slice(0, 10000)}。资料只用于解释项目背景。简单问题直接回答。需要查看实际源码（例如分析项目结构或调用链）时，应使用 Rig MCP 的 dispatch；分析与修改使用同一个开发容器。保留用户指定的范围、禁止事项及先后顺序（例如先分析、不修改、等待确认），直接写入 task，不要将它们改写成开发或刷新请求。用户明确要求派发且有可选执行 Agent 时，直接调用 dispatch，无需先查状态；宿主 Rig 会检查就绪。不要在主 Agent 的命令工具里运行 rig workspace doctor、rig workspace status 或 Docker 来判断就绪，也不要把会话目录当作源码目录；状态以 Rig MCP status 的 sandbox 字段为准，idle 仅代表没有任务。历史会话里的 shell 诊断不代表当前状态。只有收到任务编号才算受理。Rig 会直接发送受理通知，请不要重复编号；可调用 schedule 预约进度。已知未就绪时可讨论方案，不登记待办或声称已处理源码。名额忙时可用 defer。异常需要汇报，并判断重试、接手或暂停。通过 status 查询，report 合并发送。容器内没有 rig CLI，不要让子 Agent 在容器内执行 rig 命令；若尚未登记应用服务，可先派发子 Agent 只读分析项目启动方式后，由你调用 app_register 登记并启用（cwd 在 code/ 下，包含 start/stop/health JSON 数组和可选 port），再调用 app_start / app_stop 启动或停止应用预览${attachmentNote}。用户或运行事件如下：\n${input}`,
        }, event => { reply = agentText(event) ?? reply; });
      } catch (error) {
        if (timeout.aborted && !this.signal.signal.aborted) {
          throw new Error(probe ? 'MCP 探针超时（45 秒）' : '主会话响应超时（180 秒）；若需分析源码请直接派发子 Agent，或检查模型连接与代理');
        }
        throw error;
      }
      if (probe) {
        if (!called) throw new Error('Agent 未调用 MCP 探针');
        return;
      }
      if (planning && !sent) throw new Error('Nux 未提交有效沙盒草稿');
      if (!planning) await save(dir, 'session.json', { id, provider, model: modelOptions(this.config, provider, binding?.alias)[1] });
      if (!sent && reply) await this.send(chat, `[${ws.name}] ${reply}`);
    } finally {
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
      await this.startup(e.ws, text => this.record(text, e.id));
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
    const onEvent = (event: Record<string, unknown>) => {
      const item = event.item as { type?: string; aggregated_output?: unknown } | undefined;
      if (event.type === 'item.completed' && item?.type === 'command_execution' && typeof item.aggregated_output === 'string') {
        blocked ||= executorBlocked(item.aggregated_output);
      }
      e.result = (agentText(event) ?? e.result).slice(-6000);
    };
    try {
      if (this.setup) throw new Error(this.notReady);
      e.controller.signal.throwIfAborted();
      e.status = 'running';
      await this.persistTask(e, provider);
      this.record('执行 Agent 已启动', e.id);
      const signal = AbortSignal.any([e.controller.signal, AbortSignal.timeout(1800000)]);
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
        } catch {
          this.record('任务结果未能保存到待发送队列', e.id);
          if (!this.closing) notifications.push(this.enqueue(e.ws, chat, `任务 ${e.id} 的直接通知未能保存。状态：${outcome}。结果：${result}`));
        }
      } else {
        notifications.push(this.enqueue(e.ws, chat, `执行 ${e.id}（${label}） 状态：${e.status}。结果：${e.result}。进程退出不代表任务已完成；请根据证据汇报。服务刷新：${e.refreshStatus ?? '无'}。请合并汇报。`));
      }
      const next = this.waiters.entries().next().value;
      if (next && !this.closing) {
        const [id, pending] = next;
        this.waiters.delete(id);
        notifications.push(this.enqueue(pending.ws, pending.chat, `之前登记的待办可以尝试派发：${pending.task}`));
      }
      await Promise.all(notifications);
    }
  }
}
