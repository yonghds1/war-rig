import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { clearLine, createInterface, cursorTo, emitKeypressEvents, type Key } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { WeCom } from '../channels/wecom/client.js';
import { parseInteractiveInput, type IncomingAttachment } from '../core/attachments.js';
import { isPasteKey, readClipboardImage } from '../core/clipboard.js';
import { home, workspace, type Config } from '../core/config.js';
import { openLog } from '../core/logs.js';
import { TaskOutbox, taskNoticeSummary } from '../core/outbox.js';
import { Runtime } from '../runtime/index.js';
import { sandboxReadiness } from '../sandbox/index.js';

export async function handleStart(args: string[], settings: Config, version: string) {
  if (!settings.main) throw new Error('请先运行 rig init');
  const ws = workspace(settings);
  const log = await openLog(ws);
  const binding = settings.wecom;
  const secret = process.env.RIG_WECOM_SECRET || binding?.secret;
  const shutdown = new AbortController();
  const terminal = !!(process.stdin.isTTY && process.stdout.isTTY);
  const hasChannel = !!(binding && secret);
  // With a channel, non-interactive stdin can close while the listener stays online.
  const input = terminal || !hasChannel ? createInterface({ input: process.stdin, output: process.stdout, terminal }) : undefined;
  const sanitize = (text: string) => text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
  const printLine = (raw: string) => {
    if (terminal && !shutdown.signal.aborted) { clearLine(process.stdout, 0); cursorTo(process.stdout, 0); }
    console.log(raw);
    if (terminal && !shutdown.signal.aborted) input?.prompt(true);
  };
  const print = (text: string) => printLine(sanitize(text));
  const formatAttachmentTag = (index: number, kind: IncomingAttachment['kind'] = 'image', name?: string) => {
    const label = kind === 'file' ? `[文件#${index}${name ? `:${sanitize(name)}` : ''}]` : `[图片#${index}]`;
    return terminal && !process.env.NO_COLOR ? `\x1b[36m${label}\x1b[0m` : label;
  };
  const localChat = `local-${randomUUID()}`;
  let channel: WeCom | undefined;
  let online = false;
  let stage = '';
  let delivered = '';
  let notices = Promise.resolve();
  const sync = () => {
    const target = binding?.chat ?? binding?.user;
    const connection = channel;
    const summary = stage;
    if (!online || !target || !connection || !summary || summary === delivered) return;
    delivered = summary;
    notices = notices.then(async () => {
      if (connection !== channel || !online) return;
      await connection.send(target, `[${ws.name}] ${summary}`);
    }).catch(() => {
      log.record('企微启动进度发送失败');
      if (delivered === summary) delivered = '';
    });
  };
  const outbox = binding ? new TaskOutbox(join(home, 'outbox', createHash('sha256').update(JSON.stringify([binding.botId, binding.user])).digest('hex'))) : undefined;
  let flushing: Promise<void> | undefined;
  let dirty = false;
  const flushTaskNotices = () => {
    dirty = true;
    if (!outbox || !channel || !online || flushing) return;
    const connection = channel;
    dirty = false;
    flushing = outbox.flush(async notice => {
      if (connection !== channel || !online || shutdown.signal.aborted) throw new Error('企微不在线');
      await connection.send(notice.chat, notice.text);
    }).catch(() => { log.record('企微任务通知待补发'); }).finally(() => {
      flushing = undefined;
      if (dirty) flushTaskNotices();
    });
  };
  const runtime = new Runtime(settings, async (chat, text) => {
    print(`${chat === localChat ? '' : '[企微] '}Furiosa > ${text}`);
    if (chat !== localChat) {
      if (!channel || !online) throw new Error('企微连接未就绪');
      await channel.send(chat, text);
    }
  }, log.record, async (chat, text) => {
    if (chat === localChat) { print(text); return; }
    if (!outbox) throw new Error('企微任务通知未配置');
    await outbox.push({ chat, text: taskNoticeSummary(text) });
    print(`[企微] ${text}`);
    flushTaskNotices();
  });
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
  const submit = (chat: string, text: string, id = randomUUID() as string, attachments?: IncomingAttachment[]) => {
    if ((!text.trim() && !attachments?.length) || shutdown.signal.aborted) return;
    const turn = runtime.receive({ id, chat, text, ...(attachments?.length ? { attachments } : {}) }).catch(error => {
      const detail = error instanceof Error ? error.message.split('\n')[0] : '';
      log.record(`主会话处理失败：${detail}`);
      print(`主会话处理失败 ${detail}`);
      if (chat !== localChat && channel && online && !shutdown.signal.aborted) {
        void channel.send(chat, `主会话处理失败：${detail || '未知错误'}`).catch(() => {});
      }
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
  input?.on('line', line => {
    const parsed = parseInteractiveInput(line);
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
    if (terminal) input.prompt();
  });
  print(`Rig ${version} · 当前工作区 ${ws.name}`);
  log.record(`Rig ${version} 启动`);
  const progress = (text: string, diagnostic?: string) => {
    stage = text;
    log.record(text);
    print(`[沙盒] ${text}${diagnostic ? ` ${diagnostic}` : ''}`);
    sync();
  };
  const setup = args.includes('--prepare') ? runtime.startup(ws, progress, text => {
    log.record(`[沙盒] ${text}`);
    print(`[沙盒] ${text}`);
  }).catch(error => {
    if (shutdown.signal.aborted) return;
    const detail = error instanceof Error ? error.message.split('\n')[0] : '未知错误';
    progress(`沙盒准备失败（${stage}）。仍可对话，开发未开放。`, detail);
  }) : sandboxReadiness(ws).then(status => {
    if (shutdown.signal.aborted) return;
    const summary = status.state === 'ready' ? `已有沙盒可派发 ${status.agents.join(', ')}`
      : status.state === 'docker_unavailable' ? '无法查询 Docker，仍可对话'
      : status.reason ?? '可对话；派发任务时将自动按需启动沙盒（也可发送「启动沙盒」或运行 rig workspace start 预热）';
    progress(summary);
  }).catch(() => {
    if (!shutdown.signal.aborted) progress('无法确认沙盒状态，仍可对话；请检查 rig workspace status');
  });
  const listen = async () => {
    if (!binding || !secret) return;
    while (!shutdown.signal.aborted) {
      channel = new WeCom();
      await channel.run(binding.botId, secret, binding.user, message => {
        const tags = message.attachments?.map((item, index) => formatAttachmentTag(index + 1, item.kind, item.name)).join(' ');
        printLine(['[企微] 你 >', ...(message.text ? [sanitize(message.text)] : []), ...(tags ? [tags] : [])].join(' '));
        submit(message.chat, message.text, `wecom:${message.id}`, message.attachments);
      }, () => {
        online = true;
        print('[企微] 已连接');
        log.record('企微已连接');
        sync();
        flushTaskNotices();
      }, (message, error) => {
        const detail = error instanceof Error ? error.message.split('\n')[0] : '未知错误';
        print(`[企微] 图片处理失败：${detail}`);
        log.record(`企微图片下载或解密失败：${detail}`);
        void channel?.send(message.chat, `图片接收失败：${detail}`).catch(() => {});
      }).catch(() => {
        print('[企微] 连接失败，稍后重试');
        log.record('企微连接或订阅失败');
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
    clearInterval(retryNotices);
    await runtime.close();
    await Promise.allSettled([setup, listener, notices, flushing]);
    await log.flush();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
