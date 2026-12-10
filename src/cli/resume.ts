import { randomUUID } from 'node:crypto';
import { workspace, type Config } from '../core/config.js';
import { prompt } from '../core/prompt.js';
import { importLegacySession, localSessions, sessionLabel } from '../core/sessions.js';
import { stateDir } from '../sandbox/index.js';
import { handleStart } from './start.js';

export async function handleResume(args: string[], settings: Config, version: string) {
  const flags = args.slice(1).filter(arg => arg.startsWith('-'));
  const ids = args.slice(1).filter(arg => !arg.startsWith('-'));
  if (ids.length > 1 || flags.some(flag => flag !== '--tui')) throw new Error('用法：rig resume [会话编号] [--tui]');
  const sessions = await localSessions(stateDir(workspace(settings)));
  let selected = sessions.find(session => session.uid === ids[0]);
  if (!ids.length) {
    if (!sessions.length) { console.log('当前工作区没有可恢复会话。使用 rig new 开始对话。'); return; }
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('非交互环境请指定会话编号');
    sessions.forEach((session, i) => console.log(`${i + 1}. ${sessionLabel(session)} · ${session.uid}`));
    const choice = await prompt('选择编号（回车取消）：');
    if (!choice) return;
    selected = sessions[Number(choice) - 1];
  }
  if (!selected) throw new Error('当前工作区没有匹配的本地会话');
  selected = await importLegacySession(stateDir(workspace(settings)), selected);
  return handleStart(['start', ...flags], settings, version, selected.uid, selected.binding);
}

export function handleNew(args: string[], settings: Config, version: string) {
  return handleStart(['start', ...args.slice(1)], settings, version, randomUUID());
}
