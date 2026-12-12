import { readLocalModelPreference, type LocalModelPreference } from '../core/local-model-preference.js';
import { showModelPicker } from '../host/model-picker.js';
import { recentSessionHistory } from '../host/session-history.js';
import { modelOptions, defaultModelOptions } from '../core/roles.js';
import { AppObserver } from '../host/app-observer.js';
import { ProjectObserver } from '../host/project-observer.js';
import { createSessionResume } from '../host/session-resume.js';
import { InputHistory } from '../input/history.js';
import { randomUUID } from 'node:crypto';
import { CodexAppServerSession } from '../agents/codex-app-server.js';
import { sessionFile, type SessionBinding } from '../core/sessions.js';
import { sessionTasks } from '../core/tasks.js';
import { active, formatSandboxStatus, readDraft, sandboxReadiness, stateDir } from '../sandbox/index.js';
import { join } from 'node:path';
import { createInterface, emitKeypressEvents, type Key } from 'node:readline';

import { resolveConfiguredChannel, type ReplyCapability } from '../channels/index.js';
import type { IncomingAttachment } from '../core/attachments.js';
import { isPasteKey } from '../core/clipboard.js';
import { attachLineInput } from '../input/router.js';
import { effectivePreviewPort, getChannelConfig, read, workspace, type Config } from '../core/config.js';
import { openLog } from '../core/logs.js';

import { createHost } from '../host/session.js';
import { HostEventBus } from '../host/events.js';
import { ConsoleUi } from '../ui/console.js';

import { createInputHandler } from '../host/commands.js';
import { createPasteHandler } from '../host/wiring.js';
import { attachmentTag, createSubmit, localChatId, TurnTracker } from '../host/lifecycle.js';

export async function handleStart(args: string[], settings: Config, version: string, localSession?: string, restored?: SessionBinding) {
  const preference = localSession === undefined ? await readLocalModelPreference(stateDir(workspace(settings))) : undefined;
  localSession ??= preference?.uid ?? 'local';
  let next: { uid: string; binding: SessionBinding; workspace: string } | undefined;
  do {
    next = await runStart(args, settings, version, localSession, restored, restored ? undefined : preference);
    if (next) {
      settings = { ...settings, current: next.workspace };
      localSession = next.uid;
      restored = next.binding;
    }
  } while (next);
}

async function runStart(args: string[], settings: Config, version: string, localSession: string, restored?: SessionBinding, preference?: LocalModelPreference) {
  let next: { uid: string; binding: SessionBinding; workspace: string } | undefined;
  const invalid = args.slice(1).find(arg => arg !== '--tui');
  if (invalid !== undefined) throw new Error(`rig start 不支持参数 ${JSON.stringify(invalid)}；用法：rig start [--tui]`);
  const fullScreen = args.includes('--tui');
  const terminal = !!(process.stdin.isTTY && process.stdout.isTTY);
  if (fullScreen && (!terminal || process.env.TERM === 'dumb')) throw new Error('--tui 需要支持全屏的交互终端（stdin 和 stdout 均为 TTY）');
  if (!settings.main) throw new Error('请先运行 rig init');
  const ws = workspace(settings);
  if (preference) {
    const binding = await read<SessionBinding | null>(join(stateDir(ws), sessionFile(preference.uid)), null);
    if (binding && binding.provider !== preference.provider) {
      localSession = randomUUID();
      preference = { ...preference, uid: localSession };
    }
  }
  const log = await openLog(ws);
  const channelPlugin = resolveConfiguredChannel(settings);
  const channelConfig = channelPlugin ? getChannelConfig(settings, channelPlugin.id) : undefined;
  const shutdown = new AbortController();
  const hasChannel = Boolean(channelPlugin);
  const channelLabel = channelPlugin?.label ?? '聊天渠道';
  // 配置渠道后，即使非交互 stdin 关闭也要保持监听。
  const input = !fullScreen && (terminal || !hasChannel) ? createInterface({ input: process.stdin, output: process.stdout, terminal }) : undefined;
  const sanitize = (text: string) => text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
  const tracker = new TurnTracker();
  const localChat = localChatId();
  const bus = new HostEventBus();
  const tui = fullScreen ? new (await import('../ui/tui/index.js')).TuiUi({
    workspace: ws.name, localChat, workspaces: Object.keys(settings.workspaces),
    directories: settings.workspaces,
    model: restored ? restored.model : preference ? preference.model ?? undefined : settings.lanes?.main
      ? settings.lanes.main.model ?? undefined
      : (modelOptions(settings, settings.roleModels?.main?.provider ?? settings.main, settings.roleModels?.main?.alias)[1]
        ?? defaultModelOptions(settings, settings.roleModels?.main?.provider ?? settings.main)[1]),
    agent: restored?.provider ?? preference?.provider ?? settings.lanes?.main?.provider ?? settings.roleModels?.main?.provider ?? settings.main, channel: channelLabel, onOutput: () => tracker.markOutput(),
  }) : undefined;
  const consoleUi = tui ? undefined : new ConsoleUi({
    terminal,
    sanitize,
    isAborted: () => shutdown.signal.aborted,
    localChat,
    channelLabel,
    onOutput: () => tracker.markOutput(),
  });
  const ui = tui ?? consoleUi!;
  consoleUi?.setPrompt(() => input?.prompt(true));
  bus.subscribe(event => { if (event.kind !== 'reply') ui.render(event); });
  const print = (text: string) => ui.print(text);
  const reportInputError = (error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    if (tui) tui.showInputError(text);
    else print(text);
  };
  const formatAttachmentTag = (index: number, kind: IncomingAttachment['kind'] = 'image', name?: string) =>
    attachmentTag(index, kind, name ? sanitize(name) : undefined, terminal && !fullScreen && !process.env.NO_COLOR);
  const host = createHost({
    plugin: channelPlugin,
    settings,
    ws,
    bus,
    localSession,
    explicitResume: !!restored,
    localChat,
    channelLabel,
    record: log.record,
    print,
    onMessage: message => {
      const tags = message.attachments?.map((item, index) => formatAttachmentTag(index + 1, item.kind, item.name)).join(' ');
      const text = [message.text, tags].filter(Boolean).join(' ');
      if (tui) tui.append(`你 · ${channelPlugin!.label}`, text, 'user');
      else print([`[${channelPlugin!.label}] 你 >`, ...(message.text ? [sanitize(message.text)] : []), ...(tags ? [tags] : [])].join(' '));
      submit(message.chat, message.text, `${channelPlugin!.id}:${message.id}`, message.attachments, channelPlugin!.id, message.reply, message.verifiedAudience);
    },
    aborted: () => shutdown.signal.aborted,
    signal: shutdown.signal,
    observeReply: event => ui.render({
      kind: 'reply',
      session: { sessionId: event.id, workspace: event.workspace, chat: event.chat, ...(event.channelId ? { channelId: event.channelId } : {}) },
      type: event.type, text: event.text, revision: event.revision,
      ...(event.delta !== undefined ? { delta: event.delta } : {}),
    }),
  });
  const listener = host.listener;
  const runtime = host.runtime;
  if (restored) runtime.restoreMainIdentity(restored);
  else if (preference) runtime.restoreMainPreference(preference);
  const appObserver = tui ? new AppObserver((name, snapshot) => bus.emit({ kind: 'app.snapshot', workspace: name, snapshot })) : undefined;
  const projectObserver = tui ? new ProjectObserver((name, snapshot) => bus.emit({ kind: 'project.snapshot', workspace: name, snapshot })) : undefined;
  if (tui) tui.setSandboxStatusReader(async name => {
    const target = workspace(settings, name);
    const [readiness, hasActiveSandbox, hasDraft] = await Promise.all([
      sandboxReadiness(target),
      active(target).then(() => true, () => false),
      readDraft(target).then(() => true, () => false),
    ]);
    return formatSandboxStatus(readiness, { hasActiveSandbox, hasDraft });
  });
  const refreshApp = () => { void appObserver?.refresh(runtime.currentWorkspace()); };
  const refreshProjects = () => { void projectObserver?.refresh(runtime.currentWorkspace()); };
  const removeAppListener = bus.subscribe(event => {
    if (event.kind === 'workspace.changed'
      || event.kind === 'operation.state' && event.status !== 'running'
      || event.kind === 'task.state' && !['preparing', 'running', 'finishing'].includes(event.status)
      || event.kind === 'tool.activity' && event.state === 'returned' && (event.tool === 'app_register' || event.tool === 'app_stop')) refreshApp();
    if (event.kind === 'workspace.changed'
      || event.kind === 'task.state' && !['preparing', 'running', 'finishing'].includes(event.status)
      || event.kind === 'tool.activity' && event.state === 'returned' && event.tool === 'code_clone') refreshProjects();
  });
  const appPoll = appObserver ? setInterval(() => { if (!tui || tui.isSidebarVisible()) refreshApp(); }, 15000) : undefined;
  const projectPoll = projectObserver ? setInterval(() => { if (!tui || tui.isSidebarVisible()) refreshProjects(); }, 15000) : undefined;
  appPoll?.unref();
  projectPoll?.unref();
  refreshProjects();
  const heartbeat = terminal ? setInterval(() => {
    const hint = tracker.idleHint();
    if (hint && !shutdown.signal.aborted) print(hint);
  }, 30_000) : undefined;
  heartbeat?.unref();
  const stop = () => {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    try { tui?.close(); } finally { input?.close(); listener?.connection()?.close(); }
  };
  const stopped = new Promise<void>(resolve => shutdown.signal.addEventListener('abort', () => resolve(), { once: true }));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  input?.on('SIGINT', stop);
  input?.on('close', () => { if (terminal) stop(); });
  input?.setPrompt('你 > ');
  const stagedAttachments: IncomingAttachment[] = [];
  const inputHistory = new InputHistory();
  const submit = createSubmit({
    runtime,
    tracker,
    localChat,
    aborted: () => shutdown.signal.aborted,
    record: log.record,
    print,
    notifier: (chat, text, channelId) => {
      if (channelId !== channelPlugin?.id) return Promise.resolve();
      const current = listener?.connection();
      if (!current || !listener?.online()) return Promise.reject(new Error(`${channelLabel}连接未就绪`));
      return current.notify(chat, text);
    },
  });
  const paste = createPasteHandler({
    tracker,
    staged: stagedAttachments,
    print: reportInputError,
    printTag: () => {
      if (tui) { tui.clearInputNotice(); tui.refresh(); }
      else print(formatAttachmentTag(stagedAttachments.length, 'image'));
    },
    aborted: () => shutdown.signal.aborted,
  });
  const pasteTextOrImage = async () => {
    try {
      const text = await (await import('../ui/tui/clipboard.js')).pasteText();
      if (text) tui?.refresh();
      // Text is inserted through the normal TUI paste path.
      if (tui) tui.insertPastedText(text);
    } catch {
      await paste();
    }
  };
  if (terminal && input) {
    emitKeypressEvents(process.stdin, input);
    const onKeypress = (_str: string, key: Key) => { if (isPasteKey(key)) void paste(); };
    process.stdin.on('keypress', onKeypress);
    input.once('close', () => process.stdin.off('keypress', onKeypress));
  }
  const handleLineInput = createInputHandler({
    runtime,
    previewPort: name => effectivePreviewPort(settings, name),
    localChat,
    staged: stagedAttachments,
    tracker,
    print,
    resume: id => chooseSession(id),
    model: async id => {
      const wsName = runtime.currentWorkspace().name;
      if (!id && tui) {
        showModelPicker({runtime,tui,bus,localChat,wsName,shutdown:shutdown.signal,loading:()=>loadingHistory,hasAttachments:()=>stagedAttachments.length > 0,sanitize,print,reportInputError});
        return;
      }
      if (id === 'reset') {
        runtime.resetMainPreference();
        bus.emit({kind:'main.model', workspace:wsName, chat:localChat, provider:runtime.mainProvider(), source:'requested'});
        print('已清除本地偏好，恢复 Rig 默认。');
        return;
      }
      const provider = runtime.mainProvider();
      const providerLabel = provider === 'codex' ? 'Codex' : 'Claude Code';
      const models = provider === 'codex' ? await runtime.codexModels() : [];
      if (shutdown.signal.aborted || runtime.currentWorkspace().name !== wsName) return;
      const select = (model: string | null) => {
        if (shutdown.signal.aborted || runtime.currentWorkspace().name !== wsName) return;
        runtime.selectMainAgentModel(provider, model, true);
        tui?.setModel(model ? `${model}（下轮请求）` : `${providerLabel} 默认（下轮请求）`);
        print(`已选择 ${model ?? `${providerLabel} 默认`}，下轮请求使用；已记住本地选择；模型可用性由 Agent 验证。`);
      };
      if (id) {
        if (id === 'default') select(null);
        else if (provider === 'claude' || models.some(m => m.model === id)) select(id);
        else throw new Error('Codex 原生模型列表中没有此模型；使用 /model 查看');
      } else if (provider === 'claude') {
        print('当前主 Agent 为 Claude Code。使用 /model <原生模型别名或完整名称> 切换（例如 /model sonnet）；/model default 跟随 CLI 默认。名称由 Claude 验证，切换沿用当前会话，不修改配置。');
      } else if (tui) tui.showSessionPicker([
        { label: '跟随 Codex 默认（当前会话）', run: () => { try { select(null); } catch (e) { reportInputError(e); } } },
        ...models.map(m => ({ label: `${sanitize(m.label)} · ${sanitize(m.model)}${m.isDefault ? ' · 原生默认' : ''}`, run: () => { try { select(m.model); } catch (e) { reportInputError(e); } } })),
      ]);
      else print('使用 /model <原生模型ID> 或 /model default：\n' + models.map(m => `${m.model}  ${m.label}`).join('\n'));
    },
    submit: tui ? (chat, text, id, attachments) => {
      id ??= randomUUID();
      if (!/^\/(?:workspace|ws)\s/u.test(text.trim())) {
        const name = runtime.currentWorkspace().name;
        inputHistory.add({ id, workspace: name, text, attachments: attachments ?? [] });
      }
      const tags = attachments?.map((item, index) => item.kind === 'image' ? `[#图片${index + 1}]` : formatAttachmentTag(index + 1, item.kind, item.name)).join(' ');
      if (!/^\/(?:workspace|ws)\s/u.test(text.trim())) {
        tui.append('你 · 本地', [text, tags].filter(Boolean).join('\n'), 'user');
      }
      submit(chat, text, id, attachments);
    } : submit,
    aborted: () => shutdown.signal.aborted,
    signal: shutdown.signal,
    ...(tui ? { showStatus: tui.showStatus.bind(tui) } : {}),
    afterPrompt: () => { if (terminal) input?.prompt(); tui?.refresh(); },
  });
  let loadingHistory = !!restored;
  const lineLoop = input ? attachLineInput(input, terminal, handleLineInput) : undefined;
  let failure: { error: unknown } | undefined;
  let setup: Promise<void> | undefined;
  let starting = false;
  let listenerTask: Promise<void> | undefined;
  let retryNotices: ReturnType<typeof setInterval> | undefined;
  const chooseSession = createSessionResume({
    currentWorkspace: () => runtime.currentWorkspace(),
    currentSession: { workspace: ws.name, uid: localSession },
    currentSessionId: () => runtime.currentLocalSession(),
    loading: () => loadingHistory,
    // The command handler itself is tracked, so tracker.busy() would block every
    // resume. Runtime owns the actual Agent/task/app lifecycle.
    busy: () => runtime.busy() || starting,
    hasDraft: () => !!tui?.hasDraft() || stagedAttachments.length > 0,
    aborted: () => shutdown.signal.aborted,
    print: text => tui ? tui.append('会话', text) : print(text),
    ...(tui ? { picker: tui.showSessionPicker.bind(tui) } : {}),
    preview: async (selected, target) => {
      const env = { ...process.env };
      delete env.RIG_WECOM_SECRET;
      const reader = new CodexAppServerSession({ cwd: stateDir(target), options: [], env });
      try {
        const page = await reader.historyPage(selected.binding.id);
        return page.messages.slice(-8).map(message => `${message.role === 'user' ? '你' : 'Furiosa'} · 历史 > ${sanitize(message.text).slice(0, 800)}`).join('\n\n');
      } finally { reader.close(); }
    },
    switchTo: (selected, name) => { next = { uid: selected.uid, binding: selected.binding, workspace: name }; stop(); },
  });
  try {
    tui?.setHistoryLoading(loadingHistory);
    tui?.open({
      currentWorkspace: () => runtime.currentWorkspace(),
      controlTask: async (action, workspace, taskId) => { await runtime.controlTask(action, workspace, localChat, taskId); },
      appendTask: (workspace, taskId, text) => runtime.queueTaskInput(workspace, taskId, localChat, text),
      withdrawTask: (workspace, taskId, inputId) => runtime.withdrawTaskInput(workspace, taskId, localChat, inputId),
      forceStopTask: (workspace, taskId) => runtime.forceStopTask(workspace, taskId),
      stopTask: (workspace, taskId) => runtime.stopTask(workspace, taskId),
      send: text => {
        const command = text.trim();
        if (command === '/tasks') { tui.openTasks(); return; }
        if (command === '/help') tui.append('快捷键', 'PgUp/PgDn 阅读 · Ctrl+L 回到最新 · Ctrl+Q 退出');
        if (command !== '/status') {
          if (command === '/help' || /^\/(?:workspace|ws)\s/u.test(command) || command.startsWith('!')) tui.append('操作', text);
        }
        handleLineInput(text);
      },
      quit: stop, interrupt: () => {
        const current = runtime.currentWorkspace();
        void runtime.cancelCurrentLocalTurn({ workspace: current.name, localSession: runtime.currentLocalSession(), chat: localChat }).catch(error => tui?.showInputError(error instanceof Error ? error.message : String(error)));
      },
      retrieve: async () => {
        const current = runtime.currentWorkspace();
        if (tui?.hasDraft() || stagedAttachments.length) { tui?.showInputError('请先发送或清除已有草稿和附件'); return; }
        const record = inputHistory.latest(current.name);
        if (!record) { tui?.showInputError('没有可取回的本地消息'); return; }
        if (record.unavailable) { tui?.showInputError('附件已超出历史保留上限，无法完整取回'); return; }
        const revision = tui?.editRevision;
        await runtime.cancelLocalTurn({ workspace: current.name, localSession: runtime.currentLocalSession(), chat: localChat, submissionId: record.id });
        if (shutdown.signal.aborted || runtime.currentWorkspace().name !== current.name || tui?.editRevision !== revision || tui?.hasDraft() || stagedAttachments.length) return;
        stagedAttachments.push(...record.attachments.map(a => ({ ...a })));
        tui?.restoreDraft(record.text);
        tui?.append('取回编辑', '原消息与模型上下文保留；修改后需主动发送。');
      }, paste: () => void pasteTextOrImage(), image: () => void paste(), attachments: () => stagedAttachments.length,
      removeImage: () => { stagedAttachments.pop(); },
      error: error => { failure = { error }; stop(); },
    });
    print(`Rig ${version} · 当前工作区 ${ws.name}`);
    if (terminal && !fullScreen) print('提示：输入 /status 秒查环境状态，/help 查看快捷命令，支持多行粘贴合并');
    log.record(`Rig ${version} 启动`);
    if (restored) {
      const show = (label: string, text: string) => {
        const safe = sanitize(text);
        if (tui) tui.append(label, safe);
        else print(`${label} > ${safe}`);
      };
      if (restored.provider === 'codex') {
        const env = { ...process.env };
        delete env.RIG_WECOM_SECRET;
        const reader = new CodexAppServerSession({ cwd: stateDir(ws), options: [], env });
        try {
          const history = await recentSessionHistory(cursor => reader.historyPage(restored.id, cursor), () => shutdown.signal.aborted);
          for (const message of history.messages) {
            if (shutdown.signal.aborted) break;
            const state = message.state === 'interrupted' ? ' · 已中断' : message.state === 'failed' ? ' · 失败' : '';
            const label = `${message.role === 'user' ? '你 · 历史' : 'Furiosa · 历史'}${state}`;
            if (tui) tui.append(label, sanitize(message.text), message.role === 'user' ? 'user' : 'agent');
            else show(label, message.text);
          }
          if (!history.messages.length) show('会话', 'Codex 未返回可展示的聊天消息；发送消息时仍会尝试续接。');
          if (history.nextCursor) show('会话', '已加载最近最多 100 轮，Codex 中还有更早记录。');
        } catch (error) { if (!shutdown.signal.aborted) show('会话', `无法读取 Codex 历史：${error instanceof Error ? error.message : String(error)}；发送消息时仍会尝试续接。`); }
        finally { reader.close(); }
      } else show('会话', '该 Agent 暂不支持读取历史；发送消息时将尝试续接。');
      for (const task of (await sessionTasks(ws.name, localSession)).slice(-8)) {
        if (shutdown.signal.aborted) break;
        const status = ['preparing', 'running', 'finishing'].includes(task.status) ? '状态未确认' : task.status;
        show('历史任务', `${task.id} · ${status}${task.result ? `\n${task.result}` : ''}${task.inputs?.length ? `\n补充消息：\n${task.inputs.map(input => `${input.state} · ${input.text}`).join('\n')}` : ''}`);
      }
    }
    loadingHistory = false;
    tui?.setHistoryLoading(false);
    if (shutdown.signal.aborted) return;
    starting = true;
    refreshApp();
    setup = host.startup().finally(() => { starting = false; refreshApp(); });
    listenerTask = listener?.start() ?? Promise.resolve();
    retryNotices = setInterval(() => listener?.flushNotices(), 5000);
    retryNotices.unref();
    if (!terminal && input) {
      await Promise.race([stopped, new Promise<void>(resolve => input.once('close', resolve))]);
      if (!shutdown.signal.aborted) { await Promise.allSettled([tracker.drain(), setup]); await runtime.idle(); }
    } else await stopped;
    if (failure) throw failure.error;
  } finally {
    stop();
    appObserver?.close(); removeAppListener(); clearInterval(appPoll);
    projectObserver?.close(); clearInterval(projectPoll);
    lineLoop?.dispose();
    clearInterval(heartbeat);
    clearInterval(retryNotices);
    await tui?.closeTerminals();
    await runtime.close();
    await Promise.allSettled([setup, listenerTask]);
    await log.flush();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  return next;
}
