import { taskCardActivity, toolActivityLabel } from './tool-activity.js';
import { slashSuggestions } from '../../input/slash-suggestions.js';
import { agentDisplayName } from '../../agents/identity.js';
import { TaskBrowser } from './task-browser.js';
import { TaskTracking, taskModelLabel, taskStatus, duration } from '../../host/task-tracking.js';
import { toolbar } from './toolbar.js';
import { statusFooter } from './footer.js';
import { appSnapshotFields, type AppSnapshot } from '../../sandbox/app-status.js';
import { projectStatusLabel, type ProjectSnapshot } from '../../sandbox/project-status.js';
import { SandboxTerminalView } from './sandbox-terminal.js';
import type { Workspace } from '../../sandbox/types.js';
import { defaultTheme, terminalStyle, type CellStyle, type TuiTheme } from './theme.js';
import type { Key } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import termkit from 'terminal-kit';
import type { HostEvent } from '../../host/events.js';
import { terminalInput, type Pointer } from './input.js';
import { cleanText, clip, glyphs, Timeline, widthOf, wrap, scrollbar, pointAt, selectionHighlight, type Selection, type Tone } from './model.js';

import { ReplyReveal } from './reveal.js';
import { copyText, pasteText } from './clipboard.js';

type Options = { model?: string; directories?: Record<string, string>; theme?: TuiTheme; workspace: string; localChat: string; workspaces: string[]; agent: string; channel: string; onOutput: () => void };
type Actions = { appendTask?: (workspace: string, taskId: string, text: string) => Promise<unknown>; withdrawTask?: (workspace: string, taskId: string, inputId: string) => Promise<unknown>; forceStopTask?: (workspace: string, taskId: string) => Promise<void>; controlTask?: (action: 'pause' | 'resume' | 'fork', workspace: string, taskId: string) => Promise<void>; stopTask?: (workspace: string, taskId: string) => boolean; retrieve?: () => Promise<void>; currentWorkspace?: () => Workspace; send: (text: string) => void; interrupt?: () => void; quit: () => void; image: () => void; paste?: () => void; attachments: () => number; removeImage: () => void; error: (error: unknown) => void };
type Command = { label: string; run: () => void };
export type PickerGroup = { label: string; commands: Command[] };
type PickerEntry = { command?: Command; heading?: string };

export class TuiUi {
  private readonly timeline = new Timeline();
  private terminalPage = false;
  private terminals = new Map<string, SandboxTerminalView>();
  private terminalUnread = false;
  private openShell() {
    const ws = this.actions?.currentWorkspace?.();
    if (!ws) return;
    this.terminalPage = true;
    if (!this.terminals.has(ws.name)) {
      const view = new SandboxTerminalView(ws, () => this.schedule());
      this.terminals.set(ws.name, view);
      void view.start();
    }
    this.schedule();
  }
  async closeTerminals() { await Promise.allSettled([...this.terminals.values()].map(t => t.close())); this.terminals.clear(); }

  private readonly reveals = new Map<string, ReplyReveal>();
  private summaries = new Map<string, Map<number, string>>();
  private slashIndex = 0;
  private slashDismissed = false;
  private draftValue = '';
  private draftRevision = 0;
  private get draft() { return this.draftValue; }
  private set draft(text: string) { this.draftValue = text; this.draftRevision++; this.slashIndex = 0; this.slashDismissed = false; }
  get editRevision() { return this.draftRevision; }
  private cursor = 0;
  private sidebar = true;
  private sidebarWidth = 28;
  private resizingSidebar = false;
  private mouse = true;
  private drag?: number;
  private selecting = false;
  private get selection() { return this.timeline.selection; }
  private set selection(value: Selection | undefined) { this.timeline.selection = value; }
  private sideSelection?: { text: string; from: number; to: number };
  private sideDragging = false;
  private copyFeedback = '';
  private inputNotice = '';
  private loadingHistory = false;

  setHistoryLoading(loading: boolean) {
    this.loadingHistory = loading;
    this.schedule();
  }

  private mainIdentities = new Map<string, { provider: string; model?: string }>();
  private workspaceModels = new Map<string, string>();
  setModel(model: string) { this.workspaceModels.set(this.workspace, model); this.schedule(); }

  restoreDraft(text: string) { this.draft = text; this.cursor = text.length; this.schedule(); }
  hasDraft() { return this.draft.length > 0; }
  private inputNoticeTimer?: ReturnType<typeof setTimeout>;

  showInputError(text: string) {
    this.inputNotice = cleanText(text).replaceAll('\n', ' ');
    clearTimeout(this.inputNoticeTimer);
    this.inputNoticeTimer = setTimeout(() => {
      this.inputNotice = '';
      this.schedule();
    }, 4000);
    this.schedule();
  }

  clearInputNotice() {
    if (!this.inputNotice) return;
    this.inputNotice = '';
    clearTimeout(this.inputNoticeTimer);
    this.inputNoticeTimer = undefined;
    this.schedule();
  }

  private copy(text?: string) {
    if (!text) { this.copyFeedback = '没有可复制的内容'; this.schedule(); return; }
    this.copyFeedback = '正在复制…';
    void copyText(text).then(
      result => { this.copyFeedback = result === 'local' ? '已复制' : '已发送终端复制请求，请粘贴确认'; },
      () => { this.copyFeedback = '复制失败 · 可关闭鼠标操作后原生拖选'; },
    ).finally(() => this.schedule());
    this.schedule();
  }

  private sideRange() {
    const selection = this.sideSelection;
    if (!selection || selection.text !== this.sidebarFields().join('\n')) return;
    const start = Math.min(selection.from, selection.to), end = Math.max(selection.from, selection.to);
    if (start < end) return { start, end, text: selection.text.slice(start, end) };
  }

  private copySelection() {
    if (this.taskBrowser) { this.copy(this.taskBrowser.selectedText()); return; }
    if (this.sideSelection) { this.copy(this.sideRange()?.text); return; }
    this.copy(this.selection && this.timeline.selectionParts(this.selection).map(part => part.text).join('\n\n'));
  }

  private setMouse(enabled: boolean) {
    this.mouse = enabled;
    this.drag = undefined;
    this.resizingSidebar = false;
    this.selecting = false;
    this.sideDragging = false;
    if (!enabled) { this.taskBrowser?.clearSelection(); this.selection = undefined; this.sideSelection = undefined; }
    process.stdout.write(enabled ? '\x1b[?1006h\x1b[?1002h' : '\x1b[?1002l\x1b[?1006l');
  }

  private pointer(event: Pointer) {
    if (this.taskBrowser && !this.menu) {
      if (this.mouse) { if (!event.release && event.button === 0) this.copyFeedback = ''; const { width, height } = this.layout(); this.taskBrowser.pointer(event, this.tracking.list(this.workspace), width, Math.max(1, height - 5)); this.schedule(); }
      return;
    }
    if (!event.release && event.y === 0 && event.button === 0) {
      const tab = toolbar(this.terminalPage, this.terminalUnread).tabs.find(tab => event.x >= tab.x && event.x < tab.x + tab.width);
      if (tab?.page === 'terminal') this.openShell();
      else if (tab?.page === 'chat') { this.terminalPage = false; this.terminalUnread = false; void this.refreshSandboxStatus(); this.schedule(); }
      return;
    }
    if (this.terminalPage) return;

    if (event.release) { this.resizingSidebar = false; this.drag = undefined; this.selecting = false; this.sideDragging = false; return; }
    if (!this.mouse || this.menu) return;
    const { body, content, leftWidth, side, height } = this.layout();
    const row = event.y - 2;
    const inside = row >= 0 && row < body && event.x >= 0 && event.x < leftWidth;
    const button = event.button & ~28; // Ignore modifier bits, keep motion and wheel bits.
    if (this.resizingSidebar && button === 32) {
      this.sidebarWidth = Math.max(22, Math.min(60, this.layout().width - 49, this.layout().width - event.x - 1));
      this.schedule();
      return;
    }
    if (side && event.x === leftWidth && event.y >= 2 && button === 0) {
      this.resizingSidebar = true;
      this.drag = undefined;
      this.selecting = false;
      this.sideDragging = false;
      this.selection = undefined;
      this.sideSelection = undefined;
      this.schedule();
      return;
    }
    if (side && event.x > leftWidth && event.y >= 2 && (button === 0 || button === 32 && this.sideDragging)) {
      const { text, rows } = this.sidebarLayout(side, height);
      const line = rows[Math.min(row, rows.length - 1)];
      if (!line) return;
      const { offset } = pointAt({ id: 'sidebar', ...line }, event.x - leftWidth - 2);
      if (button === 0) {
        this.selection = undefined;
        this.selecting = false;
        this.copyFeedback = '';
        this.sideSelection = { text, from: offset, to: offset };
        this.sideDragging = true;
      } else if (this.sideSelection?.text === text) this.sideSelection.to = offset;
      this.schedule();
      return;
    }
    if (!body || leftWidth < 12) return;
    if (button === 0 && inside) { this.sideSelection = undefined; this.sideDragging = false; }
    if (inside && (button === 64 || button === 65)) {
      this.timeline.scroll(content, body, button === 64 ? -3 : 3);
    } else {
      const view = this.timeline.viewport(content, body);
      const bar = scrollbar(body, view);
      if (button === 32 && this.drag !== undefined && bar?.travel) {
        const fraction = Math.max(0, Math.min(1, (row - this.drag) / bar.travel));
        this.timeline.seek(content, body, Math.round(view.bottom * fraction));
      } else if (button === 0 && bar && inside && event.x === leftWidth - 2) {
        this.drag = undefined;
        if (row < bar.start || row >= bar.start + bar.size) {
          this.timeline.scroll(content, body, Math.max(1, body - 2) * (row < bar.start ? -1 : 1));
        } else this.drag = row - bar.start;
      } else if ((button === 0 && inside) || (button === 32 && this.selecting && inside)) {
        const line = view.rows[row];
        if (button === 0) {
          this.selection = undefined;
          this.selecting = false;
          this.copyFeedback = '';
        }
        if (button === 0 && line?.heading && this.timeline.toggleActivity(line.id)) { this.schedule(); return; }
        if (line && !line.heading && !line.spacer && event.x >= 4) {
          const point = pointAt(line, event.x - 4);
          if (button === 0) { this.selection = { from: point, to: point }; this.selecting = true; }
          else if (this.selection) this.selection.to = point;
        }
      } else return;
    }
    this.schedule();
  }
  private menu?: { query: string; selected: number; commands: Command[]; groups?: PickerGroup[]; title?: string; modelPanel?: { hint?: string }; cancel?: () => void; submit?: (value: string) => void };
  private screen?: InstanceType<typeof termkit.ScreenBuffer>;
  private timer?: ReturnType<typeof setTimeout>;
  private restore?: () => void;
  private actions?: Actions;
  private workspace: string;
  private channel = '未连接';
  private sandbox = '待检查';
  private appSnapshots = new Map<string, AppSnapshot>();
  private projectSnapshots = new Map<string, ProjectSnapshot>();
  private task?: { id: string; text: string };
  private taskBrowser?: TaskBrowser;
  private taskFocus?: string;
  private tracking = new TaskTracking();
  private activityTimer?: ReturnType<typeof setInterval>;
  private statusTimer?: ReturnType<typeof setInterval>;
  private taskStates = new Map<string, string>();
  private statusRequest = 0;
  private sandboxStatusReader?: (workspace: string) => Promise<string>;

  constructor(private options: Options) { this.workspace = options.workspace; }

  open(actions: Actions) {
    this.actions = actions;
    const { stdin, stdout } = process;
    const raw = stdin.isRaw;
    const paused = stdin.isPaused();
    const decoder = new StringDecoder('utf8');
    const input = terminalInput((text, key) => this.key(text, key), text => this.insert(cleanText(text)), event => this.pointer(event));
    const data = (chunk: Buffer) => input.data(decoder.write(chunk));
    const resize = () => { this.screen = undefined; this.schedule(); };
    this.restore = () => {
      stdin.off('data', data);
      stdin.off('end', actions.quit);
      stdout.off('resize', resize);
      input.close();
      try { stdin.setRawMode(raw); }
      finally {
        if (paused || !stdin.listenerCount('data')) stdin.pause();
        this.setMouse(false);
        stdout.write('\x1b[?2026l\x1b[0m\x1b[?2004l\x1b[?25h\x1b[?1049l');
      }
    };
    stdin.setRawMode(true);
    stdout.write('\x1b[?1049h\x1b[?2004h\x1b[?25l');
    this.setMouse(this.mouse);
    stdin.on('data', data);
    stdin.once('end', actions.quit);
    stdout.on('resize', resize);
    stdin.resume();
    this.activityTimer = setInterval(() => { if (this.tracking.active(this.workspace).length && !this.terminalPage) this.schedule(); }, 1000);
    this.activityTimer.unref();
    if (!this.statusRequest) void this.refreshSandboxStatus();
    this.statusTimer = setInterval(() => { if (this.isSidebarVisible()) void this.refreshSandboxStatus(); }, 15_000);
    this.statusTimer.unref();
    this.draw();
  }

  close() {
    clearInterval(this.activityTimer);
    clearInterval(this.statusTimer);
    this.reveals.clear();
    this.summaries.clear();
    clearTimeout(this.timer);
    clearTimeout(this.inputNoticeTimer);
    this.timer = undefined;
    const restore = this.restore;
    this.restore = undefined;
    this.actions = undefined;
    restore?.();
  }

  isSidebarVisible() {
    return !this.terminalPage && !this.taskBrowser && this.layout().side > 0;
  }

  showStatus(fields: [string, string][], workspace: string) {
    const sandbox = fields.find(([label]) => label === '沙盒')?.[1];
    if (sandbox && workspace === this.workspace) {
      this.statusRequest++;
      this.sandbox = sandbox;
    }
    this.append('查看状态', fields.map(([label, value]) => `${label}  ${value}`).join('\n'));
  }

  refresh() { this.schedule(); }

  setSandboxStatusReader(reader: (workspace: string) => Promise<string>) {
    this.sandboxStatusReader = reader;
    void this.refreshSandboxStatus();
  }

  private async refreshSandboxStatus() {
    const getStatus = this.sandboxStatusReader;
    if (!getStatus) return;
    const workspace = this.workspace;
    const request = ++this.statusRequest;
    try {
      const status = await getStatus(workspace);
      if (request !== this.statusRequest || workspace !== this.workspace) return;
      this.sandbox = status;
      this.schedule();
    } catch {
      if (request !== this.statusRequest || workspace !== this.workspace) return;
      this.sandbox = '状态暂不可读';
      this.schedule();
    }
  }

  insertPastedText(text: string) {
    this.insert(cleanText(text));
  }

  private schedule() {
    if (!this.restore || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      try {
        let pending = false;
        for (const [id, reveal] of this.reveals) {
          this.timeline.reveal(id, reveal.frame());
          pending ||= reveal.pending;
        }
        this.draw();
        if (pending) this.schedule();
      } catch (error) { this.actions?.error(error); }
    }, 33);
  }

  print(text: string) { this.append('Rig', text); }

  append(label: string, text: string, tone: Tone = 'system') {
    this.timeline.append(label, text, tone);
    this.options.onOutput();
    this.schedule();
  }

  render(event: HostEvent): boolean | void {
    if (this.terminalPage && ['reply', 'agent.message', 'task.notice'].includes(event.kind)) this.terminalUnread = true;

    switch (event.kind) {
      case 'main.model':
        if (event.chat !== this.options.localChat) return;
        this.workspaceModels.delete(event.workspace);
        this.mainIdentities.set(event.workspace, { provider: event.provider, model: event.model ? `${event.model}${event.source === 'requested' ? '（请求）' : ''}` : undefined });
        break;
      case 'tool.activity': {
        if (event.session.workspace !== this.workspace || event.session.chat !== this.options.localChat || event.session.channelId) break;
        const detail = event.state === 'running' ? '等待工具返回。' : event.state === 'failed' ? '工具调用失败；具体原因由主 Agent 汇报。' : '工具已返回；不代表子任务或后台操作已完成。';
        this.timeline.update(`tool:${event.id}`, { label: toolActivityLabel(event.tool, event.state), text: detail, expanded: false, tone: 'activity' });
        break;
      }
      case 'reasoning.summary': {
        if (event.session.chat !== this.options.localChat) return;
        const id = `summary:${JSON.stringify([event.session.sessionId, event.itemId])}`;
        const parts = this.summaries.get(id) ?? new Map<number, string>();
        if (!parts.has(event.index) && parts.size >= 16) return;
        parts.set(event.index, ((parts.get(event.index) ?? '') + event.delta).slice(0, 12000));
        this.summaries.set(id, parts);
        if (this.summaries.size > 64) this.summaries.delete(this.summaries.keys().next().value!);
        const text = [...parts].sort(([a], [b]) => a - b).map(([, part]) => part).join('\n\n');
        if (text.trim()) this.timeline.update(id, { label: '推理摘要', turn: event.session.sessionId, text, tone: 'reasoning', expanded: false });
        break;
      }
      case 'reply': {
        if (!this.restore) return false;
        const id = `reply:${event.session.sessionId}`;
        if (!this.timeline.accepts(id, event.revision)) return false;
        const active = event.type === 'delta';
        const reveal = this.reveals.get(id) ?? new ReplyReveal();
        const display = reveal.receive(event.text, !active);
        if (active) this.reveals.set(id, reveal);
        else this.reveals.delete(id);
        this.timeline.update(id, {
          label: `${event.session.chat === this.options.localChat ? 'Furiosa' : `Furiosa · ${event.session.channelId ?? this.options.channel}`} ${event.type === 'abort' ? '· 已中断' : event.type === 'delta' ? '· 回复中' : ''}`.trim(),
          text: event.text, turn: event.session.sessionId, tone: 'agent', revision: event.revision, active,
        }, display);
        this.options.onOutput();
        this.schedule();
        return event.type === 'complete';
      }
      case 'local.turn':
        if (event.workspace === this.workspace && event.chat === this.options.localChat) {
          if (event.state === 'cancelling') this.showInputError('正在停止当前回合…');
          else if (event.state === 'failed') this.showInputError('当前回合失败或停止未确认，请检查状态');
          else if (event.state === 'cancelled') this.showInputError('当前回合已停止；已执行操作与后台任务保留');
        }
        break;
      case 'app.snapshot': this.appSnapshots.set(event.workspace, event.snapshot); break;
      case 'project.snapshot': this.projectSnapshots.set(event.workspace, event.snapshot); break;
      case 'workspace.changed': {
        this.taskFocus = undefined;
        this.taskBrowser = undefined;
        this.workspace = event.workspace;
        this.sandbox = '正在读取状态';
        this.statusRequest++;
        const latestTask = this.tracking.active(this.workspace).at(-1) ?? this.tracking.latest(this.workspace);
        this.task = latestTask ? { id: latestTask.taskId, text: taskStatus(latestTask.status) } : undefined;
        void this.refreshSandboxStatus();
        break;
      }
      case 'agent.message':
        if (!event.suppressDisplay) this.append(event.chat === this.options.localChat ? 'Furiosa' : `Furiosa · ${event.channelId ?? this.options.channel}`, event.text, 'agent');
        break;
      case 'task.notice': this.append('任务通知', event.text); break;
      case 'task.state': {
        const task = this.tracking.update(event);
        const status = taskStatus(task.status);
        this.taskStates.set(event.taskId, status);
        if (this.taskStates.size > 100) this.taskStates.delete(this.taskStates.keys().next().value!);
        if (event.workspace !== this.workspace) break;
        if (this.taskFocus === task.taskId && !this.tracking.active(this.workspace).some(active => active.taskId === task.taskId)) this.taskFocus = undefined;
        this.task = { id: task.taskId, text: status };
        const title = `${task.role ?? '子任务'} · ${taskModelLabel(task)} · ${task.taskId} · ${status}`;
        const summary = task.summary?.split('\n', 1)[0] ?? '';
        const text = [summary.length > 160 ? `${summary.slice(0, 157)}…` : summary,
          ...taskCardActivity(task.recentActivities ?? []), '完整命令与输出见子任务详情'].filter(Boolean).join('\n');
        this.timeline.update(`task:${task.taskId}`, { label: title, text, result: task.detail, expanded: false, tone: 'activity' });
        break;
      }
      case 'operation.state': {
        const id = `operation:${event.operationId}`;
        this.timeline.update(id, { label: `应用启动 · ${event.workspace}`, text: event.status === 'failed' ? `启动失败：${event.detail}` : event.text, tone: 'system', active: event.status === 'running' });
        this.options.onOutput();
        break;
      }
      case 'progress':
        if (event.taskId) {
          if (!event.workspace || event.workspace === this.workspace) this.task = { id: event.taskId, text: event.text };
        } else if (event.scope === 'sandbox') {
          if (!event.workspace || event.workspace === this.workspace) {
            this.statusRequest++;
            this.sandbox = event.text;
            if (/就绪|准备失败|验证未通过|无头调用成功/.test(event.text)) void this.refreshSandboxStatus();
          }
        } else this.append('进度', event.text);
        this.options.onOutput();
        break;
      case 'channel.notice':
        this.append(event.channelId, event.detail);
        break;
      case 'channel.state':
        this.channel = event.state === 'ready' ? '已连接' : event.state === 'offline' ? '离线' : '连接异常';
        if (event.detail) this.append(event.channelId, event.detail);
        break;
      case 'log': break;
    }
    this.schedule();
  }

  showSessionPicker(commands: Command[], title?: string, cancel?: () => void, modelPanel?: { hint?: string }) {
    this.menu = { query: '', selected: 0, commands, title, cancel, modelPanel };
    this.schedule();
  }

  showGroupedPicker(groups: PickerGroup[], title?: string, cancel?: () => void, modelPanel?: { hint?: string }) {
    this.menu = { query: '', selected: 0, commands: [], groups, title, cancel, modelPanel };
    this.schedule();
  }

  showModelInput(title: string, submit: (value: string) => void, cancel: () => void) {
    this.menu = { query: '', selected: 0, commands: [], title, submit, cancel, modelPanel: {} };
    this.schedule();
  }

  openTasks() {
    this.taskBrowser = new TaskBrowser();
    this.schedule();
  }

  private taskActions() {
    const task = this.tracking.list(this.workspace).find(t => t.taskId === this.taskBrowser?.taskId);
    if (!task) return;
    const fail = (error: unknown) => this.showInputError(error instanceof Error ? error.message : String(error));
    const commands: Command[] = [];
    if (['queued', 'preparing', 'running', 'paused'].includes(task.status)) commands.push({ label: '发消息（当前回合结束后处理）', run: () => {
      this.showModelInput(`发送给 ${task.taskId} · ${task.summary?.slice(0, 35) ?? ''}`, text => {
        void this.actions?.appendTask?.(task.workspace, task.taskId, text)?.then(() => this.showInputError('补充消息已保存并排队'), fail);
      }, () => {});
    } });
    for (const input of task.inputs ?? []) if (input.state === 'queued') commands.push({ label: `撤回：${input.text}`, run: () => {
      void this.actions?.withdrawTask?.(task.workspace, task.taskId, input.id)?.catch(fail);
    } });
    if (['queued', 'preparing', 'running', 'finishing', 'paused', 'stopping'].includes(task.status)) commands.push({ label: '停止任务', run: () => {
      if (!this.actions?.stopTask?.(task.workspace, task.taskId)) this.showInputError('任务状态已变化');
    } });
    if (['running', 'finishing', 'stopping', 'stop_unconfirmed'].includes(task.status)) commands.push({ label: '强制停止任务进程', run: () => { void this.actions?.forceStopTask?.(task.workspace, task.taskId).catch(fail); } });
    const controls = task.status === 'paused' ? ['resume', 'fork'] as const : task.status === 'running' && task.providerSessionId ? ['pause'] as const : [];
    for (const action of controls) commands.push({ label: `${{ pause: '暂停', resume: '恢复', fork: '分叉（共享文件）' }[action]}任务`, run: () => { void this.actions?.controlTask?.(action, task.workspace, task.taskId).catch(fail); } });
    if (commands.length) this.showSessionPicker(commands, '子任务操作');
    else this.showInputError('任务已结束，无可执行操作');
  }

  private commands(): Command[] {
    const send = (text: string) => () => this.actions?.send(text);
    return [
      { label: '查看状态 /status', run: send('/status') },
      { label: '切换模型 /model', run: send('/model') },
      { label: '打开沙盒终端 Ctrl+T', run: () => this.openShell() },
      { label: '关闭沙盒终端会话', run: () => { const t = this.terminals.get(this.workspace); this.terminals.delete(this.workspace); void t?.close().catch(() => {}); } },
      { label: '恢复会话 /resume', run: send('/resume') },
      ...this.options.workspaces.map(name => ({ label: `切换工作区 ${name}`, run: send(`/workspace ${name}`) })),
      { label: '附加剪贴板图片', run: () => this.actions?.image() },
      { label: '显示或隐藏侧栏', run: () => { this.sidebar = !this.sidebar; if (this.sidebar) void this.refreshSandboxStatus(); } },
      { label: this.mouse ? '关闭鼠标操作' : '开启鼠标操作', run: () => this.setMouse(!this.mouse) },
      { label: '回到最新消息', run: () => this.timeline.latest() },
      { label: '子任务列表 /tasks', run: () => this.openTasks() },
      { label: '查看当前子任务详情', run: () => { this.taskFocus = this.tracking.active(this.workspace).at(-1)?.taskId; } },
      { label: '暂停／恢复／分叉子任务', run: () => {
        const tasks = this.tracking.list(this.workspace).filter(t =>
          t.status === 'paused' || (t.status === 'running' && t.providerSessionId));
        if (!tasks.length) { this.showInputError('没有可操作的任务'); return; }
        this.showSessionPicker(tasks.map(t => ({ label: `${t.taskId} · ${t.summary ?? t.status}`, run: () => {
          const actions = t.status === 'running' ? ['pause'] as const
            : (t.agent === 'claude' || t.agent === 'codex') ? ['resume', 'fork'] as const : ['resume'] as const;
          this.showSessionPicker(actions.map(action => ({ label: `${{ pause: '暂停', resume: '恢复', fork: '分叉（不复制文件）' }[action]} ${t.taskId}`, run: () => {
            void this.actions?.controlTask?.(action, t.workspace, t.taskId)
              .then(() => this.showInputError('操作已受理，以任务状态为准'))
              .catch(error => this.showInputError(error instanceof Error ? error.message : String(error)));
          } })));
        } })));
      } },
      { label: '选择并停止子任务（不停止主对话）', run: () => {
        const tasks = this.tracking.active(this.workspace);
        if (!tasks.length) { this.showInputError('没有运行中的子任务'); return; }
        const confirm = (t: (typeof tasks)[number]) => this.showSessionPicker([
          { label: `确认停止子任务 ${t.taskId}`, run: () => this.showInputError(this.actions?.stopTask?.(t.workspace, t.taskId) ? '已请求停止子任务，等待执行器退出' : '任务状态已变化，未发送停止请求') },
          { label: '取消', run: () => {} },
        ]);
        if (tasks.length === 1) { confirm(tasks[0]); return; }
        this.showSessionPicker(tasks.map(t => ({ label: `${t.taskId} · ${t.summary ?? t.status}`, run: () => confirm(t) })));
      } },
      { label: '展开或折叠最近活动', run: () => this.timeline.toggleLatestActivity() },
      { label: '取回最近消息并编辑', run: () => { void this.actions?.retrieve?.().catch(() => this.showInputError('取回失败')); } },
      { label: '帮助 /help', run: send('/help') },
      { label: '复制选中文本 Ctrl+Shift+C', run: () => this.copySelection() },
      { label: '复制沙盒状态', run: () => this.copy(cleanText(this.sandbox)) },
      { label: '查看沙盒诊断', run: () => this.append('沙盒诊断', cleanText(this.sandbox)) },
      { label: '复制最近回复', run: () => this.copy(this.timeline.replies()[0]?.raw) },
      { label: '查找并复制旧回复', run: () => {
        const commands = this.timeline.replies().map((reply, index) => ({
          label: `${index + 1}. ${reply.label} · ${clip(reply.text.replaceAll('\n', ' '), 180)}`,
          run: () => this.copy(this.timeline.replyText(reply.id)),
        }));
        if (commands.length) this.menu = { query: '', selected: 0, commands };
        else this.copy();
      } },
      { label: '退出 Rig', run: () => this.actions?.quit() },
    ];
  }

  private matches() {
    const menu = this.menu;
    if (!menu) return [];
    if (!menu.groups) return menu.commands.filter(command => command.label.toLowerCase().includes(menu.query.toLowerCase()));
    return menu.groups.flatMap(group => group.commands.filter(command => command.label.toLowerCase().includes(menu.query.toLowerCase())));
  }

  private groupedEntries(): PickerEntry[] {
    const menu = this.menu;
    if (!menu?.groups) return [];
    const query = menu.query.toLowerCase();
    return menu.groups.flatMap(group => {
      const commands = group.commands.filter(command => command.label.toLowerCase().includes(query));
      return commands.length
        ? [{ heading: group.label } as PickerEntry, ...commands.map(command => ({ command } as PickerEntry))]
        : [];
    });
  }

  private insert(text: string) {
    if (this.taskBrowser && !this.menu) return;
    this.taskFocus = undefined;
    if (this.terminalPage) { this.terminals.get(this.workspace)?.paste(text); return; }

    if (this.menu) {
      const query = text.replaceAll('\n', ' ');
      this.menu.query += this.menu.groups && !this.menu.query && query === '/' ? '' : query;
      this.menu.selected = 0;
    }
    else {
      this.draft = this.draft.slice(0, this.cursor) + text + this.draft.slice(this.cursor);
      this.cursor += text.length;
    }
    this.schedule();
  }

  private key(text: string, key: Key) {
    if (this.taskBrowser && !this.menu) {
      if (key.ctrl && key.name === 'q') this.actions?.quit();
      else if (key.ctrl && (key.name === 'c' || key.name === 'y')) this.copySelection();
      else if (key.name === 'escape' && this.taskBrowser.clearSelection()) this.copyFeedback = '';
      else if ((key.name === 'return' || key.name === 'enter' || text === 'a') && this.taskBrowser.taskId) this.taskActions();
      else if ((key.name === 'escape' || key.name === 'left') && this.taskBrowser.taskId) this.taskBrowser.key('escape', this.tracking.list(this.workspace));
      else if (key.name === 'escape' || key.name === 'left') { this.copyFeedback = ''; this.taskFocus = this.tracking.active(this.workspace).find(task => task.taskId === this.taskBrowser?.taskId)?.taskId; this.taskBrowser = undefined; }
      else this.taskBrowser.key(key.name ?? text, this.tracking.list(this.workspace), Math.max(1, this.layout().height - 6));
      this.schedule();
      return;
    }
    if (!this.terminalPage && !this.menu && this.taskFocus) {
      const tasks = this.tracking.active(this.workspace);
      const index = tasks.findIndex(t => t.taskId === this.taskFocus);
      if (index < 0) this.taskFocus = undefined;
      else if (key.name === 'escape') { this.taskFocus = undefined; this.schedule(); return; }
      else if (key.name === 'up' || key.name === 'down') {
        this.taskFocus = key.name === 'down' && index === tasks.length - 1 ? undefined : tasks[Math.max(0, index + (key.name === 'up' ? -1 : 1))]?.taskId;
        this.schedule(); return;
      } else if (key.name === 'return' || key.name === 'enter' || key.name === 'right') {
        this.taskBrowser = new TaskBrowser(); this.taskBrowser.taskId = this.taskFocus; this.schedule(); return;
      } else this.taskFocus = undefined;
    }

    if (this.terminalPage) {
      if (key.sequence === '\x1d' || key.ctrl && key.name === ']') { this.terminalPage = false; this.terminalUnread = false; void this.refreshSandboxStatus(); this.schedule(); return; }
      const view = this.terminals.get(this.workspace);
      if (key.shift && key.name === 'pageup') view?.page(view.terminal.rows);
      else if (key.shift && key.name === 'pagedown') view?.page(-view.terminal.rows);
      else if ((key.name === 'return' || key.name === 'enter') && view && !view.running && !view.connecting) { this.terminals.delete(this.workspace); void view.close().catch(() => {}); this.openShell(); }
      else view?.input(key.sequence || text);
      return;
    }
    const suggestions = this.commandSuggestions();
    if (suggestions.length && !key.ctrl && !key.meta) {
      const selected = Math.min(this.slashIndex, suggestions.length - 1);
      if (key.name === 'escape') this.slashDismissed = true;
      else if (key.name === 'up' || key.name === 'down') this.slashIndex = (selected + (key.name === 'up' ? suggestions.length - 1 : 1)) % suggestions.length;
      else if (key.name === 'tab' || (key.name === 'return' && !suggestions.some(([command]) => command === this.draft))) {
        // Complete the draft without executing a command or sending partial chat.
        const command = suggestions[selected][0];
        this.draft = command + (['/workspace', '/ws', '/image'].includes(command) ? ' ' : '');
        this.cursor = this.draft.length;
        this.slashDismissed = true;
      }
      if (['escape', 'up', 'down', 'tab'].includes(key.name ?? '') || (key.name === 'return' && this.slashDismissed)) { this.schedule(); return; }
    }
    if (key.name === 'escape' && !this.menu && !this.selection && !this.sideSelection) { this.actions?.interrupt?.(); return; }
    if (key.ctrl && key.name === 't') { this.openShell(); return; }

    if (key.ctrl && key.name === 'c') {
      if (this.selection || this.sideSelection) this.copySelection();
      else this.actions?.interrupt?.();
      return;
    }
    if (key.ctrl && key.shift && key.name === 'v') {
      const menu = this.menu;
      const actions = this.actions;
      void pasteText().then(text => {
        if (actions && this.actions === actions && this.menu === menu) this.insert(cleanText(text));
      }, () => {
        this.copyFeedback = '无法读取剪贴板 · 请使用终端原生粘贴';
        this.schedule();
      });
      return;
    }
    if (key.ctrl && key.name === 'v') { (this.actions?.paste ?? this.actions?.image)?.(); return; }
    if (key.ctrl && key.name === 'p') { this.actions?.image(); return; }
    if (key.ctrl && key.name === 'q') { this.actions?.quit(); return; }
    if (key.ctrl && key.name === 'k') {
      this.menu = this.menu ? undefined : { query: '', selected: 0, commands: this.commands() };
    } else if (this.menu) {
      const menu = this.menu;
      const matches = this.matches();
      if (key.name === 'escape') { this.menu = undefined; menu.cancel?.(); }
      else if (key.name === 'up') menu.selected = Math.max(0, menu.selected - 1);
      else if (key.name === 'down') menu.selected = Math.max(0, Math.min(matches.length - 1, menu.selected + 1));
      else if (key.name === 'return' || key.name === 'enter') {
        if (menu.submit) { const value = menu.query.trim(); if (value) { this.menu = undefined; menu.submit(value); } this.schedule(); return; }
        const command = matches[menu.selected];
        if (command) { this.menu = undefined; command.run(); }
      }
      else if (key.name === 'backspace') { menu.query = glyphs(menu.query).slice(0, -1).join(''); menu.selected = 0; }
      else if (!key.ctrl && !key.meta && text && !text.startsWith('\x1b')) this.insert(cleanText(text));
    } else if (key.ctrl && key.name === 'y') this.copySelection();
    else if (key.ctrl && key.name === 'u') { this.draft = ''; this.cursor = 0; }
    else if (key.ctrl && key.name === 'a') this.cursor = 0;
    else if (key.ctrl && key.name === 'e') this.cursor = this.draft.length;
    else if (key.ctrl && key.name === 'w') {
      const before = this.draft.slice(0, this.cursor).replace(/\s+\S*$/u, '');
      this.draft = before + this.draft.slice(this.cursor);
      this.cursor = before.length;
    }
    else if (key.name === 'escape') { this.selection = undefined; this.sideSelection = undefined; this.copyFeedback = ''; }
    else if (key.name === 'pageup' || key.name === 'pagedown') {
      const view = this.layout();
      if (view.body) this.timeline.scroll(view.content, view.body, Math.max(1, view.body - 2) * (key.name === 'pageup' ? -1 : 1));
    } else if ((key.ctrl && (key.name === 'j' || key.name === 'enter')) || key.name === 'enter') this.insert('\n');
    else if (key.name === 'return') {
      if (!this.loadingHistory && (this.draft.trim() || this.actions?.attachments())) {
        const draft = this.draft;
        this.draft = ''; this.cursor = 0;
        this.timeline.latest();
        this.actions?.send(draft);
      }
    } else if (key.ctrl && key.name === 'l') this.timeline.latest();
    else if (key.name === 'f2') this.timeline.toggleLatestActivity();
    else {
      const before = this.draft.slice(0, this.cursor), after = this.draft.slice(this.cursor);
      const previous = glyphs(before).at(-1)?.length ?? 0;
      const next = glyphs(after)[0]?.length ?? 0;
      if (key.name === 'left') this.cursor -= previous;
      else if (key.name === 'right') this.cursor += next;
      else if (key.name === 'up' || key.name === 'down') {
        const view = this.layout();
        if (key.name === 'up' && view.caret === 0 && view.taskHeight > 1) { this.taskFocus = this.tracking.active(this.workspace).at(-1)?.taskId; this.schedule(); return; }
        const row = view.draft[view.caret + (key.name === 'up' ? -1 : 1)];
        if (row) this.cursor = Math.max(0, row.offset + clip(row.text, view.x).length - view.imagePrefix.length);
      } else if (key.name === 'home') this.cursor = before.lastIndexOf('\n') + 1;
      else if (key.name === 'end') this.cursor += after.indexOf('\n') < 0 ? after.length : after.indexOf('\n');
      else if (key.name === 'backspace') {
        if (!this.cursor && this.actions?.attachments()) this.actions.removeImage();
        else { this.cursor -= previous; this.draft = before.slice(0, this.cursor) + after; }
      }
      else if (key.name === 'delete') this.draft = before + after.slice(next);
      else if (!key.ctrl && !key.meta && text && !text.startsWith('\x1b')) this.insert(cleanText(text));
    }
    this.schedule();
  }

  private commandSuggestions() {
    return this.slashDismissed || this.menu || this.taskFocus || this.taskBrowser || this.terminalPage
      ? [] : slashSuggestions(this.draft, this.cursor);
  }

  private layout() {
    const width = Math.max(1, (process.stdout.columns || 80) - 1);
    const height = Math.max(1, process.stdout.rows || 24);
    const side = this.sidebar && width >= 101
      ? Math.max(22, Math.min(60, width - 49, this.sidebarWidth)) : 0;
    const leftWidth = width - (side ? side + 1 : 0);
    const content = Math.max(1, leftWidth - 7);
    const draftWidth = Math.max(1, leftWidth - 6);
    const count = this.actions?.attachments() ?? 0;
    const imagePrefix = Array.from({ length: count }, (_, i) => `[#图片${i + 1}] `).join('');
    const text = imagePrefix + this.draft;
    const cursor = imagePrefix.length + this.cursor;
    const draft = wrap(text, draftWidth);
    let caret = draft.length - 1;
    while (draft[caret].offset > cursor) caret--;
    let x = widthOf(text.slice(draft[caret].offset, cursor));
    if (x >= draftWidth) { x = 0; caret++; if (!draft[caret]) draft.push({ text: '', offset: cursor }); }
    const edit = Math.min(draft.length, Math.max(1, Math.min(5, height - 7)));
    const top = Math.max(0, caret - edit + 1);
    const padding = Number(leftWidth >= 12 && height >= 8);
    const editY = Math.max(0, height - edit - 1 - padding);
    const tasks = this.tracking.active(this.workspace);
    const taskHeight = tasks.length ? Math.min(4, tasks.length + 1, Math.max(0, editY - padding - 5)) : 0;
    const suggestions = this.commandSuggestions();
    const slashHeight = Math.min(suggestions.length, 5, Math.max(0, editY - padding - taskHeight - 4));
    const taskY = editY - padding - taskHeight - slashHeight;
    const noticeY = taskHeight ? taskY - 1 : editY - Math.max(2, padding + 1);
    const noticeHeight = (this.loadingHistory || this.inputNotice) && noticeY >= 2 ? 1 : 0;
    const body = Math.max(0, (noticeHeight ? noticeY : taskY) - 2 - Number(this.timeline.unread));
    return { width, height, side, leftWidth, content, draft, x, caret, top, edit, body, editY, padding, imagePrefix, noticeHeight, noticeY, taskHeight, taskY, suggestions, slashHeight };

  }

  private sidebarEntries(side = this.layout().side || this.sidebarWidth, height = Math.max(1, process.stdout.rows || 24)): { text: string; maxLines?: number; heading?: boolean }[] {
    const sandbox = this.sandbox.includes('Codex 执行配置与上次核验不一致')
      ? '运行中 · Agent 未核验'
      : this.sandbox;
    const snapshot = this.appSnapshots.get(this.workspace);
    const preview = snapshot ? appSnapshotFields(snapshot).map(([k, v]) => `${k}  ${v}`) : ['预览模式  未知', '预览状态  待查询'];
    const channelLine = this.options.channel ? `${this.options.channel}  ${this.channel}` : '外部渠道  未配置';
    const fallbackTask = this.task ?? (() => {
      const latest = this.tracking.active(this.workspace).at(-1) ?? this.tracking.latest(this.workspace);
      return latest ? { id: latest.taskId, text: taskStatus(latest.status) } : undefined;
    })();
    const topEntries: { text: string; maxLines?: number; heading?: boolean }[] = [
      { text: '工作区', heading: true },
      { text: this.workspace },
      { text: '' },
      { text: '项目', heading: true },
    ];
    const bottomEntries: { text: string; maxLines?: number; heading?: boolean }[] = [
      { text: '' },
      { text: `主 Agent  ${agentDisplayName(this.mainIdentities.get(this.workspace)?.provider ?? this.options.agent)}` },
      { text: channelLine },
      { text: '' },
      { text: '沙盒', heading: true },
      { text: sandbox, maxLines: 3 },
      { text: '' },
      { text: '应用预览', heading: true },
      ...preview.map(text => ({ text })),
      { text: '' },
      { text: '最近任务', heading: true },
      { text: fallbackTask?.id ?? '无' },
      { text: fallbackTask?.text ?? '' },
    ];
    const contentWidth = Math.max(1, side - 2);
    const fixedRows = [...topEntries, ...bottomEntries].reduce(
      (sum, entry) => sum + Math.min(entry.maxLines ?? 1, wrap(cleanText(entry.text), contentWidth).length),
      0,
    );
    const projectBudget = Math.max(2, Math.max(0, height - 2) - fixedRows);
    const projects = this.projectSnapshots.get(this.workspace);
    let projectEntries: { text: string; maxLines?: number; heading?: boolean }[];
    if (projects?.projects.length) {
      const nameCounts = new Map<string, number>();
      for (const project of projects.projects) nameCounts.set(project.name, (nameCounts.get(project.name) ?? 0) + 1);
      const items = projects.projects.map(project => ({
        title: (nameCounts.get(project.name) ?? 0) > 1 ? project.path : project.name,
        detail: `  ${projectStatusLabel(project)}${project.head ? ` · ${project.head}` : ''}`,
      }));
      if (items.length * 2 <= projectBudget) {
        projectEntries = items.flatMap(item => [{ text: item.title }, { text: item.detail }]);
      } else {
        const shown = Math.max(1, Math.floor((projectBudget - 1) / 2));
        const hidden = items.length - shown;
        projectEntries = [
          ...items.slice(0, shown).flatMap(item => [{ text: item.title }, { text: item.detail }]),
          ...(hidden > 0 ? [{ text: `… 另有 ${hidden} 个项目` }] : []),
        ];
      }
    } else {
      const emptyText = projects?.availability === 'missing_code'
        ? '未创建 code/'
        : projects?.availability === 'empty'
          ? '未发现源码目录'
          : projects?.availability === 'error'
            ? '项目状态读取失败'
            : '项目状态待查询';
      projectEntries = [{ text: emptyText }];
    }
    return [...topEntries, ...projectEntries, ...bottomEntries].map(entry => ({ ...entry, text: cleanText(entry.text) }));
  }

  private sidebarFields() {
    return this.sidebarEntries().map(entry => entry.text);
  }

  private sidebarLayout(side: number, height: number) {
    const entries = this.sidebarEntries(side, height);
    const contentWidth = Math.max(1, side - 2);
    let offset = 0;
    const rows = entries.flatMap(entry => {
      const text = entry.text;
      const base = offset;
      offset += text.length + 1;
      const wrapped = wrap(text, contentWidth);
      const limit = entry.maxLines ?? 1;
      const visible = wrapped.slice(0, limit);
      if (wrapped.length > limit && visible.length) {
        const last = visible[visible.length - 1];
        visible[visible.length - 1] = {
          ...last,
          text: contentWidth >= 2 ? `${clip(last.text, contentWidth - 1)}…` : clip(last.text, contentWidth),
        };
      }
      return visible.map(row => ({ text: row.text, offset: base + row.offset, heading: entry.heading }));
    }).slice(0, Math.max(0, height - 2));
    return { text: entries.map(entry => entry.text).join('\n'), rows };
  }

  private draw() {
    const { width, height, side, leftWidth, content, draft, x, caret, top, edit, body, editY, padding, imagePrefix, noticeHeight, noticeY, taskHeight, taskY, suggestions, slashHeight } = this.layout();
    const screen = this.screen ??= new termkit.ScreenBuffer({ dst: termkit.terminal, width, height });
    // Transparent cells are skipped by the terminal blitter, leaving stale text.
    screen.fill({ attr: { defaultColor: true, bgDefaultColor: true }, char: ' ' });
    const color = process.env.NO_COLOR === undefined;
    const theme: TuiTheme = this.options.theme ?? defaultTheme;
    const put = (x: number, y: number, text: string, limit: number, strong = false, style: CellStyle = {}) => {
      if (x >= width || y >= height || y < 0) return;
      screen.put({ x, y, attr: terminalStyle({ bold: strong, ...style }, color), wrap: false, dx: 1, dy: 0 }, clip(cleanText(text).replaceAll('\n', ' '), Math.max(0, Math.min(limit, width - x))));
    };
    const header = toolbar(this.terminalPage, this.terminalUnread);
    for (const tab of header.tabs) put(tab.x, 0, tab.text, tab.width, tab.active, tab.active ? theme.tabActive : theme.tabInactive);
    if (width - header.brandX >= 7) put(header.brandX, 0, 'WAR RIG', 7, false, theme.muted);
    if (this.taskBrowser && !this.menu) {
      put(1, 2, this.taskBrowser.header(this.tracking.list(this.workspace)), width - 2, true, theme.title);
      put(1, 3, this.taskBrowser.taskId ? 'Enter 操作/发消息 · ↑↓ 滚动 · 2–4 更多信息 · Esc 返回列表' : '↑↓ 选择 · Enter 查看 · Esc 返回对话', width - 2, false, theme.muted);
      this.taskBrowser.rows(this.tracking.list(this.workspace), width - 5, Math.max(1, height - 5)).forEach((row, i) => {
        put(2, i + 4, row, width - 5, /^(执行记录|[›✓✗$])/.test(row), /^(执行记录|[›✓✗$])/.test(row) ? theme.title : theme.body);
        const selected = this.taskBrowser?.highlight(i);
        if (selected) put(2 + widthOf(selected.before), i + 4, selected.text, width - 5 - widthOf(selected.before), false, theme.selection);
      });
      if (height > 4) put(1, height - 1, this.inputNotice || this.copyFeedback || '拖选文本 · Ctrl+Shift+C / Ctrl+Y 复制', width - 2, false, theme.muted);
      const trackHeight = Math.max(1, height - 5);
      const bar = this.taskBrowser.bar(trackHeight);
      if (bar) for (let row = 0; row < trackHeight; row++) {
        const thumb = row >= bar.start && row < bar.start + bar.size;
        put(width - 2, row + 4, thumb ? '┃' : '│', 1, false, thumb ? theme.agent : theme.muted);
      }
      process.stdout.write('\x1b[?2026h\x1b[?25l');
      try { screen.draw({ delta: false }); } finally { process.stdout.write('\x1b[0m\x1b[?2026l'); }
      return;
    }
    if (this.terminalPage) {
      const view = this.terminals.get(this.workspace);
      view?.resize(width, Math.max(1, height - 2));
      const caret = view?.draw(screen, 1);
      put(0, height - 1, `${view?.state ?? '未连接'} · Ctrl+] 返回对话 · Shift+PgUp/PgDn 历史`, width, false, theme.muted);
      process.stdout.write('\x1b[?2026h\x1b[?25l');
      try { screen.draw({ delta: false }); }
      finally { process.stdout.write(`\x1b[0m\x1b[${Math.min(height - 1, caret?.y ?? 1) + 1};${Math.min(width - 1, caret?.x ?? 0) + 1}H${view?.cursorVisible ? '\x1b[?25h' : ''}\x1b[?2026l`); }
      return;
    }
    put(0, 1, '─'.repeat(width), width);
    const view = this.timeline.viewport(content, body);
    const selected = new Map(this.selection ? this.timeline.selectionParts(this.selection).map(part => [part.id, part]) : []);
    view.rows.forEach((row, index) => {
      if (row.spacer) return;
      const y = index + 2;
      const chat = row.tone === 'user' || row.tone === 'agent';
      const identity = row.tone === 'user' ? theme.user : theme.agent;
      const toolAccent = row.tone === 'activity' && row.heading ? row.text.startsWith('✗') ? theme.warning : row.text.startsWith('▶') ? theme.title : undefined : undefined;
      if (row.heading) put(2, y, chat || (row.tone === 'activity' || row.tone === 'reasoning') ? row.text : `· ${row.text}`, content + 2, chat || !!toolAccent, chat ? identity : toolAccent ?? theme.muted);
      else {
        if (chat) put(2, y, '│', 1, false, { ...identity, ...theme.divider, bold: false });
        const codeRow = row.spans?.some(span => span.style.code);
        const base = codeRow ? theme.code : theme.body;
        if (codeRow && color) put(4, y, ' '.repeat(content), content, false, base);
        put(4, y, row.text, content, false, base);
        for (const span of row.spans ?? []) {
          const start = span.start;
          const offset = widthOf(row.text.slice(0, start));
          put(4 + offset, y, row.text.slice(start, span.end), content - offset, false, { ...base, ...(span.style.role ? theme[span.style.role] : {}), ...(span.style.bold ? { bold: true } : {}), ...(span.style.italic ? { italic: true } : {}), ...(span.style.dim ? { dim: true } : {}) });
        }
        const highlight = selectionHighlight(row, selected.get(row.id));
        if (highlight) {
          const offset = widthOf(highlight.before);
          put(4 + offset, y, highlight.text, content - offset, false, theme.selection);
        }
      }
    });
    const bar = leftWidth >= 12 ? scrollbar(body, view) : undefined;
    if (bar) for (let row = 0; row < body; row++) {
      const thumb = row >= bar.start && row < bar.start + bar.size;
      put(leftWidth - 2, row + 2, thumb ? '┃' : '│', 1, false, { dim: !thumb });
    }
    if (side) {
      const column = width - side;
      for (let y = 2; y < height; y++) put(leftWidth, y, this.resizingSidebar ? '┃' : '│', 1, false, this.resizingSidebar ? theme.attachment : theme.muted);
      const range = this.sideRange();
      this.sidebarLayout(side, height).rows.forEach((row, index) => {
        put(column + 1, index + 2, row.text, side - 2, Boolean(row.heading), row.heading ? theme.title : undefined);
        if (!range) return;
        const start = Math.max(0, range.start - row.offset);
        const end = Math.min(row.text.length, range.end - row.offset);
        if (end <= start) return;
        const cells = widthOf(row.text.slice(0, start));
        put(column + 1 + cells, index + 2, row.text.slice(start, end), side - 2 - cells, Boolean(row.heading), theme.selection);
      });
    }
    if (this.timeline.unread && (noticeHeight ? noticeY : taskY) > 2) put(2, (noticeHeight ? noticeY : taskY) - 1, `↓ ${this.timeline.unreadCount} 条新内容 · Ctrl+L`, leftWidth - 2, false, theme.muted);
    if (taskHeight > 1) {
      const tasks = this.tracking.active(this.workspace);
      const selectedIndex = tasks.findIndex(t => t.taskId === this.taskFocus);
      const first = selectedIndex < 0 ? Math.max(0, tasks.length - taskHeight + 1) : Math.max(0, selectedIndex - taskHeight + 2);
      put(2, taskY, `子任务 · ${tasks.length}${this.taskFocus ? ' · ↑↓ 选择 · Enter 查看 · Esc 返回输入' : ' · ↑ 选择'}`, leftWidth - 4, false, theme.muted);
      tasks.slice(first, first + taskHeight - 1).forEach((task, i) => {
        const selected = this.taskFocus === task.taskId;
        const elapsed = task.startedAt && ['preparing', 'running', 'finishing'].includes(task.status) ? ` · ${duration(Date.now() - task.startedAt)}` : '';
        put(2, taskY + 1 + i, `${selected ? '›' : ' '} ${task.taskId} · ${taskStatus(task.status)}${elapsed} · ${taskModelLabel(task)} · ${task.summary ?? task.role ?? task.agent ?? 'Agent'}`, leftWidth - 4, selected, selected ? theme.menuSelected : theme.muted);
      });
    }
    if (slashHeight) {
      const first = Math.max(0, this.slashIndex - slashHeight + 1);
      suggestions.slice(first, first + slashHeight).forEach(([command, description], i) => {
        const active = first + i === this.slashIndex;
        const style = active ? { ...theme.menu, ...theme.menuSelected } : theme.menu;
        const y = editY - padding - slashHeight + i;
        put(1, y, ' '.repeat(Math.max(0, leftWidth - 2)), leftWidth - 2, false, style);
        put(2, y, `${active ? '›' : ' '} ${command}  ${description}${active ? '  · Tab 补全' : ''}`, leftWidth - 4, active, style);
      });
    }
    const panel = theme.input;
    const panelWidth = Math.max(0, leftWidth - 2);
    for (let line = -padding; line < edit + padding; line++) {
      put(1, editY + line, ' '.repeat(panelWidth), panelWidth, false, panel);
    }
    draft.slice(top, top + edit).forEach((row, index) => {
      const y = editY + index;
      const imageText = row.text.slice(0, Math.max(0, imagePrefix.length - row.offset));
      put(4, y, row.text, leftWidth - 6, false, panel);
      if (imageText) put(4, y, imageText, leftWidth - 6, true, { ...panel, ...theme.attachment, ...(!color ? theme.selection : {}) });
    });
    if (noticeHeight) put(2, noticeY, this.loadingHistory ? '正在加载会话历史… 可编辑，暂不可发送' : this.inputNotice ? `⚠ ${this.inputNotice}` : this.tracking.line(this.workspace), leftWidth - 4, false, this.loadingHistory || this.inputNotice ? theme.warning : theme.muted);
    if (height > 1) put(2, height - 1, (this.copyFeedback || ((side && this.sideRange() || [...selected.values()].some(part => part.text)) ? 'Ctrl+Shift+C 复制选区 · Esc 取消' : statusFooter(this.mainIdentities.get(this.workspace)?.provider ?? this.options.agent, this.workspaceModels.get(this.workspace) ?? (this.mainIdentities.has(this.workspace) ? this.mainIdentities.get(this.workspace)?.model : this.options.model), this.options.directories?.[this.workspace], leftWidth - 2))), leftWidth - 2, false, theme.muted);
    let cursorX = Math.min(leftWidth - 1, x + 4), cursorY = editY + caret - top;
    if (this.menu) {
      const matches = this.matches();
      const panel = this.menu.modelPanel;
      const roomy = !!panel && height >= 9;
      const menuWidth = Math.max(1, Math.min(panel ? 116 : 60, panel && width >= 48 ? width - 8 : width));
      const left = Math.floor((width - menuWidth) / 2);
      const extra = roomy ? 2 : 0;
      const entries: PickerEntry[] = this.menu.groups ? this.groupedEntries() : matches.map(command => ({ command }));
      const selectedCommand = matches[this.menu.selected];
      const selectedEntry = Math.max(0, entries.findIndex(entry => entry.command === selectedCommand));
      const count = Math.max(0, roomy ? Math.min(Math.max(3, Math.floor(height * .62)), height - 6, Math.max(3, entries.length)) : Math.min(8, Math.max(0, height - 3)));
      const y = Math.max(0, Math.floor((height - count - 2 - extra) / 2));
      const first = Math.max(0, Math.min(Math.max(0, entries.length - count), selectedEntry - count + 1));
      for (let line = 0; line < count + 2 + extra; line++) put(left, y + line, ' '.repeat(menuWidth), menuWidth, false, theme.menu);
      put(left, y, `── ${this.menu.title ?? '命令面板'} · Esc 返回/取消`, menuWidth, false, { ...theme.menu, ...theme.title });
      put(left, y + 1, this.menu.groups && !this.menu.query ? '> / 筛选模型…' : `> ${this.menu.query}`, menuWidth, false, theme.menu);
      entries.slice(first, first + count).forEach((entry, index) => {
        const command = entry.command;
        if (!command) {
          put(left + 1, y + index + 2, `· ${entry.heading}`, menuWidth - 2, true, { ...theme.menu, ...theme.title });
          return;
        }
        const selected = command === selectedCommand;
        put(left, y + index + 2, `${selected ? '›' : ' '} ${command.label}`, menuWidth, false, selected ? { ...theme.menu, ...theme.menuSelected } : theme.menu);
      });
      if (roomy) {
        const modelIndex = matches.slice(0, this.menu.selected + 1).filter(command => !/CLI 默认|输入模型别名|返回 Agent|取消，不做更改/u.test(command.label)).length;
        const modelCount = matches.filter(command => !/CLI 默认|输入模型别名|返回 Agent|取消，不做更改/u.test(command.label)).length;
        const groupHint = this.menu.groups
          ? (modelCount ? `${modelIndex} / ${modelCount} 个模型` : '没有匹配的模型')
          : undefined;
        put(left + 1, y + count + 2, panel.hint ?? (groupHint ?? (matches.length ? `${this.menu.selected + 1} / ${matches.length} 项` : this.menu.submit ? '输入模型别名或完整名称' : '没有匹配项')), menuWidth - 2, false, { ...theme.menu, ...theme.title });
        put(left + 1, y + count + 3, this.menu.submit ? 'Enter 下一步   Esc 返回' : '↑↓ 选择   Enter 确认   Esc 返回   直接输入筛选', menuWidth - 2, false, theme.menu);
      }
      cursorX = left + Math.min(menuWidth - 1, 2 + widthOf(this.menu.query)); cursorY = y + 1;
    }
    // Cell diffs leave stale cache entries in the trailing cells of wide glyphs.
    // Terminals supporting synchronized updates present the frame after the cursor is restored.
    process.stdout.write('\x1b[?2026h\x1b[?25l');
    try {
      screen.draw({ delta: false });
    } finally {
      process.stdout.write(`\x1b[0m\x1b[${Math.min(height - 1, cursorY) + 1};${Math.min(width - 1, cursorX) + 1}H\x1b[?25h\x1b[?2026l`);
    }
  }
}
