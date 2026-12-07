import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { clearLine, createInterface, cursorTo, emitKeypressEvents, type Key } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveConfiguredChannel, type ChannelConnection, type ReplyCapability } from '../channels/index.js';
import { parseInteractiveInput, type IncomingAttachment } from '../core/attachments.js';
import { isPasteKey, readClipboardImage } from '../core/clipboard.js';
import { effectivePreviewPort, getChannelConfig, home, save, workspace, type Config } from '../core/config.js';
import { openLog } from '../core/logs.js';
import { TaskOutbox, taskNoticeSummary } from '../core/outbox.js';
import { Runtime } from '../runtime/index.js';
import type { ReplyDisplayEvent } from '../runtime/types.js';
import { activate, active, app, previewUrls, workspaceProgress } from '../sandbox/index.js';

export async function handleStart(args: string[], settings: Config, version: string) {
  if (!settings.main) throw new Error('请先运行 rig init');
  const ws = workspace(settings);
  if (settings.agents.includes('codex') && settings.workspaceCodexDockerBoundary?.[ws.name] === undefined && !settings.workspaceCodexNativeUserns?.[ws.name]) {
    settings.workspaceCodexDockerBoundary = { ...settings.workspaceCodexDockerBoundary, [ws.name]: true };
    await save(home, 'config.json', settings);
  }
  const log = await openLog(ws);
  const channelPlugin = resolveConfiguredChannel(settings);
  const channelConfig = channelPlugin ? getChannelConfig(settings, channelPlugin.id) : undefined;
  const shutdown = new AbortController();
  const terminal = !!(process.stdin.isTTY && process.stdout.isTTY);
  const hasChannel = Boolean(channelPlugin);
  const channelLabel = channelPlugin?.label ?? '聊天渠道';
  // 配置渠道后，即使非交互 stdin 关闭也要保持监听。
  const input = terminal || !hasChannel ? createInterface({ input: process.stdin, output: process.stdout, terminal }) : undefined;
  const sanitize = (text: string) => text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
  let lastOutputAt = Date.now();
  let terminalStreamActive = false;
  let streamLabel = '';
  let streamCommitted = false;
  const finishTerminalStream = () => {
    if (!terminalStreamActive) return;
    terminalStreamActive = false;
    process.stdout.write('\n');
    if (!shutdown.signal.aborted) input?.prompt(true);
  };
  const printLine = (raw: string) => {
    finishTerminalStream();
    if (terminal && !shutdown.signal.aborted) { clearLine(process.stdout, 0); cursorTo(process.stdout, 0); }
    console.log(raw);
    if (terminal && !shutdown.signal.aborted) input?.prompt(true);
  };
  const print = (text: string) => { lastOutputAt = Date.now(); printLine(sanitize(text)); };
  const replyLabel = (event: ReplyDisplayEvent) => {
    if (event.chat === localChat) return '';
    return event.channelId
      ? `[${event.channelId} · ${event.workspace}] `
      : `[${event.workspace}] `;
  };
  const observeReply = (event: ReplyDisplayEvent) => {
    if (!terminal) return false;
    const label = replyLabel(event);
    if (event.type === 'delta') {
      if (!terminalStreamActive || streamLabel !== label) {
        finishTerminalStream();
        if (label) process.stdout.write(sanitize(label));
        streamLabel = label;
        streamCommitted = false;
        terminalStreamActive = true;
      }
      process.stdout.write(sanitize(event.delta ?? ''));
      lastOutputAt = Date.now();
      return true;
    }
    if (event.type === 'complete') {
      if (!terminalStreamActive) {
        if (label) process.stdout.write(sanitize(label));
        process.stdout.write(sanitize(event.text) + '\n');
        streamCommitted = true;
        lastOutputAt = Date.now();
        if (!shutdown.signal.aborted) input?.prompt(true);
        return true;
      }
      streamCommitted = true;
      finishTerminalStream();
      lastOutputAt = Date.now();
      return true;
    }
    finishTerminalStream();
    return true;
  };
  const formatAttachmentTag = (index: number, kind: IncomingAttachment['kind'] = 'image', name?: string) => {
    const label = kind === 'file' ? `[文件#${index}${name ? `:${sanitize(name)}` : ''}]` : `[图片#${index}]`;
    return terminal && !process.env.NO_COLOR ? `\x1b[36m${label}\x1b[0m` : label;
  };
  const localChat = `local-${randomUUID()}`;
  let channel: ChannelConnection | undefined;
  let online = false;
  let stage = '';
  let delivered = '';
  let notices = Promise.resolve();
  const sync = () => {
    const target = channelPlugin?.defaultTarget(channelConfig);
    const connection = channel;
    const summary = stage;
    if (!online || !target || !connection || !summary || summary === delivered) return;
    delivered = summary;
    notices = notices.then(async () => {
      if (connection !== channel || !online) return;
      await connection.notify(target, `[${ws.name}] ${summary}`);
    }).catch(() => {
      log.record(`${channelLabel}启动进度发送失败`);
      if (delivered === summary) delivered = '';
    });
  };
  const outbox = channelPlugin && channelConfig ? new TaskOutbox(join(home, 'outbox', channelPlugin.outboxKey(channelConfig))) : undefined;
  let flushing: Promise<void> | undefined;
  let dirty = false;
  const flushTaskNotices = () => {
    dirty = true;
    if (!outbox || !channel || !online || flushing) return;
    const connection = channel;
    dirty = false;
    flushing = outbox.flush(async notice => {
      if (connection !== channel || !online || shutdown.signal.aborted) throw new Error(`${channelLabel}不在线`);
      await connection.notify(notice.chat, notice.text);
    }).catch(() => { log.record(`${channelLabel}任务通知待补发`); }).finally(() => {
      flushing = undefined;
      if (dirty) flushTaskNotices();
    });
  };
  const runtime = new Runtime(settings, async (chat, text, options) => {
    if (!options?.suppressDisplay) print(`${chat === localChat ? '' : `[${channelLabel}] `}Furiosa > ${text}`);
    if (chat !== localChat) {
      if (!channel || !online) throw new Error(`${channelLabel}连接未就绪`);
      if (!channelPlugin?.capabilities?.images && options?.images?.length) {
        log.record(`${channelLabel}不支持图片，已降级为仅发送文本`);
        await channel.notify(chat, text);
      } else {
        await channel.notify(chat, text, options);
      }
    }
  }, log.record, async (chat, text) => {
    if (chat === localChat) { print(text); return; }
    if (!outbox) throw new Error(`${channelLabel}任务通知未配置`);
    await outbox.push({ chat, text: taskNoticeSummary(text) });
    print(`[${channelLabel}] ${text}`);
    flushTaskNotices();
  }, text => {
    log.record(text);
    print(`[沙盒] ${text}`);
  }, observeReply);
  let pendingTurns = 0;
  let turnStartedAt: number | undefined;
  const heartbeat = terminal ? setInterval(() => {
    if (pendingTurns > 0 && turnStartedAt && !shutdown.signal.aborted && Date.now() - lastOutputAt >= 25_000) {
      const elapsed = Math.max(1, Math.round((Date.now() - turnStartedAt) / 1000));
      const formatted = elapsed >= 60 ? `${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒` : `${elapsed} 秒`;
      print(`[提示] 后台仍在处理中（已耗时 ${formatted}），请稍候...`);
    }
  }, 30_000) : undefined;
  heartbeat?.unref();
  const stop = () => { shutdown.abort(); input?.close(); channel?.close(); };
  const stopped = new Promise<void>(resolve => shutdown.signal.addEventListener('abort', () => resolve(), { once: true }));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  input?.on('SIGINT', stop);
  input?.on('close', () => { if (terminal) stop(); });
  input?.setPrompt('你 > ');
  const incoming = new Set<Promise<void>>();
  const stagedAttachments: IncomingAttachment[] = [];
  let pasting = false;
  const submit = (chat: string, text: string, id = randomUUID() as string, attachments?: IncomingAttachment[], channelId?: string, reply?: ReplyCapability) => {
    if ((!text.trim() && !attachments?.length) || shutdown.signal.aborted) return;
    if (pendingTurns === 0) turnStartedAt = Date.now();
    pendingTurns++;
    const turn = runtime.receive({ id, chat, text, ...(attachments?.length ? { attachments } : {}), ...(channelId ? { channelId } : {}), ...(reply ? { reply } : {}) }).catch(error => {
      const detail = error instanceof Error ? error.message.split('\n')[0] : '';
      log.record(`主会话处理失败：${detail}`);
      print(`主会话处理失败 ${detail}`);
      if (chat !== localChat && channel && online && !shutdown.signal.aborted) {
        void channel.notify(chat, `主会话处理失败：${detail || '未知错误'}`).catch(() => {});
      }
    }).finally(() => {
      pendingTurns = Math.max(0, pendingTurns - 1);
      if (pendingTurns === 0) turnStartedAt = undefined;
    });
    incoming.add(turn);
    void turn.finally(() => incoming.delete(turn));
  };
  if (terminal && input) {
    emitKeypressEvents(process.stdin, input);
    const onKeypress = (_str: string, key: Key) => {
      if (shutdown.signal.aborted || pasting || !isPasteKey(key)) return;
      pasting = true;
      const task = readClipboardImage().then(
        data => {
          stagedAttachments.push({ kind: 'image', data });
          if (!shutdown.signal.aborted) printLine(formatAttachmentTag(stagedAttachments.length, 'image'));
        },
        error => print(`读取剪贴板图片失败：${error instanceof Error ? error.message : String(error)}`),
      ).finally(() => { pasting = false; });
      incoming.add(task);
      void task.finally(() => incoming.delete(task));
    };
    process.stdin.on('keypress', onKeypress);
    input.once('close', () => process.stdin.off('keypress', onKeypress));
  }
  const handleLineInput = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed.startsWith('!')) {
      const cmd = trimmed.slice(1).trim();
      if (!cmd) {
        print('用法：!<宿主机命令>，例如 !docker ps');
        if (terminal) input?.prompt();
        return;
      }
      const task = new Promise<void>(resolve => {
        const child = spawn(process.env.SHELL || 'bash', ['-lc', cmd], {
          cwd: ws.root,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        const append = (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-16000); };
        child.stdout.on('data', append);
        child.stderr.on('data', append);
        const timer = setTimeout(() => child.kill('SIGTERM'), 60_000);
        child.once('close', (code, sig) => {
          clearTimeout(timer);
          if (output.trim()) print(output.trimEnd());
          if (code !== 0) print(`[命令退出 ${code ?? sig}]`);
          resolve();
        });
        child.once('error', err => {
          clearTimeout(timer);
          print(`[命令执行失败] ${err.message}`);
          resolve();
        });
      });
      incoming.add(task);
      void task.finally(() => incoming.delete(task));
      if (terminal) input?.prompt();
      return;
    }
    if (trimmed === '/help') {
      print('快捷命令：/status 查看当前环境进度 | /workspace <名> 切换工作区 | /image <路径> 附带图片 | !<命令> 执行宿主机命令 | 直接发送自然语言对话');
      if (terminal) input?.prompt();
      return;
    }
    if (trimmed === '/status') {
      const task = (async () => {
        const wp = await workspaceProgress(ws);
        const spec = await active(ws).catch(() => undefined);
        const urls = spec?.app ? previewUrls(spec.app, effectivePreviewPort(settings, ws.name)) : [];
        const appHealth = spec?.app && wp.stage === 'ready'
          ? await app(ws, 'health').then(() => '就绪', () => '未就绪')
          : spec?.app ? '未启动' : '未登记';
        const exec = runtime.executionSummary(ws);
        const appTask = runtime.appSummary(ws);
        const execInfo = exec
          ? ` | 任务=${exec.id}(${exec.status}${exec.elapsedSeconds !== undefined ? `, ${exec.elapsedSeconds}s` : ''})${exec.currentStep ? ` · ${exec.currentStep}` : ''}`
          : '';
        const appTaskInfo = appTask && appTask.status !== 'ready'
          ? ` | 应用启动=${appTask.status}(${appTask.elapsedSeconds}s)${appTask.stage ? ` · ${appTask.stage}` : ''}`
          : '';
        print(`[状态] 阶段=${wp.stage} | 源码目录=${wp.codeDirs.join(', ') || '无'} | 可派发=${wp.readiness.agents.join(', ') || '无'} | 应用=${appHealth}${urls.length ? ` | 预览=${urls.join(' ')}` : ''}${appTaskInfo}${execInfo}`);
      })().catch(error => {
        print(`[状态] 查询失败：${error instanceof Error ? error.message : String(error)}`);
      });
      incoming.add(task);
      void task.finally(() => incoming.delete(task));
      if (terminal) input?.prompt();
      return;
    }
    const parsed = parseInteractiveInput(raw);
    const carried = stagedAttachments.splice(0);
    if (parsed.paste) {
      const task = readClipboardImage().then(
        data => submit(localChat, parsed.text, undefined, [...carried, { kind: 'image', data }]),
        error => print(`读取剪贴板图片失败：${error instanceof Error ? error.message : String(error)}`),
      );
      incoming.add(task);
      void task.finally(() => incoming.delete(task));
    } else {
      const attachments = [...carried, ...(parsed.attachments ?? [])];
      submit(localChat, parsed.text, undefined, attachments.length ? attachments : undefined);
    }
    if (terminal) input?.prompt();
  };
  let lineBuffer: string[] = [];
  let lineTimer: ReturnType<typeof setTimeout> | undefined;
  input?.on('line', line => {
    if (!terminal) { handleLineInput(line); return; }
    lineBuffer.push(line);
    clearTimeout(lineTimer);
    lineTimer = setTimeout(() => {
      const combined = lineBuffer.splice(0).join('\n');
      handleLineInput(combined);
    }, 80);
  });
  print(`Rig ${version} · 当前工作区 ${ws.name}`);
  if (terminal) print('提示：输入 /status 秒查环境状态，/help 查看快捷命令，支持多行粘贴合并');
  log.record(`Rig ${version} 启动`);
  const progress = (text: string, diagnostic?: string) => {
    stage = text;
    log.record(text);
    print(`[沙盒] ${text}${diagnostic ? ` ${diagnostic}` : ''}`);
    sync();
  };
  const emptyCodeHint = '当前工作区尚未包含项目源码（缺少 code/ 或 code/ 为空）。请直接发送 Git 仓库地址（可附带分支名）让我下载到 code/，或自行将源码放入 code/ 后再配置沙盒';
  const setup = args.includes('--prepare') ? (async () => {
    const wp = await workspaceProgress(ws);
    if (shutdown.signal.aborted) return;
    if (wp.stage === 'need_code') { progress(emptyCodeHint); return; }
    if (wp.stage === 'need_sandbox_draft') {
      progress(`已有源码（${wp.codeDirs.join(', ')}），正在自动分析并生成沙盒配置`);
      await runtime.planSandbox(ws, 'local', false, true);
      if (shutdown.signal.aborted) return;
    } else if (wp.stage === 'draft_pending_activate') {
      await activate(ws);
      progress('已自动启用沙盒草稿（.rig/sandbox/Dockerfile）');
    }
    await runtime.startup(ws, progress, text => {
      log.record(`[沙盒] ${text}`);
      print(`[沙盒] ${text}`);
    });
  })().catch(error => {
    if (shutdown.signal.aborted) return;
    const detail = error instanceof Error ? error.message.split('\n')[0] : '未知错误';
    progress(`沙盒准备失败（${stage}）。仍可对话，开发未开放。`, detail);
  }) : workspaceProgress(ws).then(async wp => {
    if (shutdown.signal.aborted) return;
    if (wp.stage === 'draft_pending_activate') {
      await activate(ws);
      progress('已自动启用沙盒草稿（.rig/sandbox/Dockerfile）；派发任务时将自动按需启动沙盒（也可发送「启动沙盒」或运行 rig workspace start 预热）');
      return;
    }
    const summary = wp.stage === 'ready'
      ? `已有沙盒可派发 ${wp.readiness.agents.join(', ')}`
      : wp.stage === 'docker_unavailable'
      ? '无法查询 Docker，仍可对话'
      : wp.stage === 'need_code'
      ? emptyCodeHint
      : wp.stage === 'need_sandbox_draft'
      ? `已有源码（${wp.codeDirs.join(', ')}），尚未配置开发沙盒；可直接对话触发分析生成草稿，或运行 rig workspace init`
      : wp.readiness.reason ?? '可对话；派发任务时将自动按需启动沙盒（也可发送「启动沙盒」或运行 rig workspace start 预热）';
    progress(summary);
  }).catch(() => {
    if (!shutdown.signal.aborted) progress('无法确认沙盒状态，仍可对话；请检查 rig workspace status');
  });
  const listen = async () => {
    if (!channelPlugin || !channelConfig) return;
    while (!shutdown.signal.aborted) {
      const started = channelPlugin.connect(channelConfig, {
        onMessage: message => {
          const tags = message.attachments?.map((item, index) => formatAttachmentTag(index + 1, item.kind, item.name)).join(' ');
          printLine([`[${channelPlugin.label}] 你 >`, ...(message.text ? [sanitize(message.text)] : []), ...(tags ? [tags] : [])].join(' '));
          submit(message.chat, message.text, `${channelPlugin.id}:${message.id}`, message.attachments, message.channelId ?? channelPlugin.id, message.reply);
        },
        onReady: () => {
          online = true;
          print(`[${channelPlugin.label}] 已连接`);
          log.record(`${channelPlugin.label}已连接`);
          sync();
          flushTaskNotices();
        },
        onImageError: (message, error) => {
          const detail = error instanceof Error ? error.message.split('\n')[0] : '未知错误';
          print(`[${channelPlugin.label}] 图片处理失败：${detail}`);
          log.record(`${channelPlugin.label}图片下载或解密失败：${detail}`);
          void channel?.notify(message.chat, `图片接收失败：${detail}`).catch(() => {});
        },
      });
      if (!started) break;
      channel = started.connection;
      await started.done.catch(() => {
        print(`[${channelPlugin.label}] 连接失败，稍后重试`);
        log.record(`${channelPlugin.label}连接或订阅失败`);
      });
      online = false;
      await delay(3000, undefined, { signal: shutdown.signal }).catch(() => {});
    }
  };
  const listener = listen();
  const retryNotices = setInterval(flushTaskNotices, 5000);
  retryNotices.unref();
  try {
    if (!terminal && input) {
      await Promise.race([stopped, new Promise<void>(resolve => input.once('close', resolve))]);
      if (!shutdown.signal.aborted) { await Promise.allSettled([...incoming, setup]); await runtime.idle(); }
    } else await stopped;
  } finally {
    stop();
    clearTimeout(lineTimer);
    clearInterval(heartbeat);
    clearInterval(retryNotices);
    await runtime.close();
    await Promise.allSettled([setup, listener, notices, flushing]);
    await log.flush();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
