import { open } from 'node:fs/promises';
import { relative, join } from 'node:path';
import { active, codeRoot, confined, execute } from './spec.js';
import { inspectContainer } from './docker.js';
import type { Workspace } from './types.js';

export type AppObservation = {
  version: 1;
  mode: 'dev' | 'preview' | null;
  state: 'running' | 'stopped' | 'switching' | 'failed' | 'unknown';
  healthy: boolean | null;
  targetMode?: 'dev' | 'preview';
};
export type AppSnapshot = {
  modeRecord?: PreviewModeRecord;
  observation?: AppObservation;
  availability: 'observed' | 'unregistered' | 'unsupported' | 'stopped' | 'error';
  checkedAt: string;
};
export function parseAppObservation(text: string): AppObservation {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('应用状态须为 JSON 对象');
  const v = value as Record<string, unknown>;
  if (v.version !== 1 || ![null, 'dev', 'preview'].includes(v.mode as string | null) ||
      !['running', 'stopped', 'switching', 'failed', 'unknown'].includes(v.state as string) ||
      ![null, true, false].includes(v.healthy as boolean | null) ||
      (v.targetMode !== undefined && !['dev', 'preview'].includes(v.targetMode as string))) throw new Error('应用状态协议无效');
  return { version: 1, mode: v.mode as AppObservation['mode'], state: v.state as AppObservation['state'], healthy: v.healthy as boolean | null,
    ...(v.targetMode ? { targetMode: v.targetMode as 'dev' | 'preview' } : {}) };
}
// Owned by the project's successful start/switch transaction, never written by Rig.
export type PreviewModeRecord = { version: 1; mode: 'dev' | 'preview'; updatedAt: string };
export function parsePreviewModeRecord(text: string): PreviewModeRecord {
  const v = JSON.parse(text);
  if (!v || v.version !== 1 || !['dev', 'preview'].includes(v.mode) ||
      typeof v.updatedAt !== 'string' || !v.updatedAt.trim() || !Number.isFinite(Date.parse(v.updatedAt))) {
    throw new Error('预览模式记录格式无效');
  }
  return { version: 1, mode: v.mode, updatedAt: v.updatedAt };
}
export async function readPreviewModeRecord(root: string): Promise<PreviewModeRecord | undefined> {
  try {
    const path = await confined(root, '.rig/preview-mode.json');
    const file = await open(path, 'r');
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 4096) throw new Error('预览模式记录须为不超过 4KiB 的文件');
      const buffer = Buffer.alloc(4097);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 4096) throw new Error('预览模式记录超过 4KiB');
      return parsePreviewModeRecord(buffer.subarray(0, bytesRead).toString('utf8'));
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
export async function readAppSnapshot(ws: Workspace): Promise<AppSnapshot> {
  const checkedAt = new Date().toISOString();
  let modeRecord: PreviewModeRecord | undefined;
  try {
    const spec = await active(ws).catch(error => {
      if (error instanceof Error && error.message.startsWith('请先执行')) return undefined;
      throw error;
    });
    if (!spec?.app) return { checkedAt, availability: 'unregistered' };
    const root = await codeRoot(ws);
    modeRecord = await readPreviewModeRecord(root);
    if (!spec.app.status) return { checkedAt, modeRecord, availability: 'unsupported' };
    const current = await inspectContainer(ws);
    if (current.state !== 'running') return { checkedAt, modeRecord, availability: current.state === 'not_running' ? 'stopped' : 'error' };
    const cwd = await confined(root, relative(root, await confined(ws.root, spec.app.cwd)));
    const { stdout } = await execute('docker', ['exec', '--workdir', join('/workspace', relative(root, cwd)), current.id, ...spec.app.status], { timeout: 4000, maxBuffer: 65536 });
    return { checkedAt, modeRecord, availability: 'observed', observation: parseAppObservation(stdout) };
  } catch { return { checkedAt, modeRecord, availability: 'error' }; }
}
export function appSnapshotFields(snapshot: AppSnapshot): [string, string][] {
  if (snapshot.modeRecord) {
    const fields: [string, string][] = [['预览模式', `${snapshot.modeRecord.mode} 预览（最后成功）`]];
    const healthy = snapshot.availability === 'observed' ? snapshot.observation?.healthy : null;
    fields.push(['健康检查', healthy === true ? '通过' : healthy === false ? '未通过' : '未检查']);
    if (snapshot.availability === 'stopped') fields.push(['沙盒状态', '已停止']);
    if (snapshot.availability === 'error') fields.push(['状态读取', '异常']);
    return fields;
  }
  if (snapshot.availability === 'unsupported') return [['预览模式', '未确认（尚无模式记录）']];
  const o = snapshot.observation;
  const mode = o?.mode ? `${o.mode} 预览${snapshot.availability === 'observed' && o.state !== 'stopped' ? '' : '（上次）'}` : '未知';
  const state = { observed: o ? ({ running: '运行中', stopped: '已停止', switching: '切换中', failed: '失败', unknown: '无法确认' }[o.state]) : '无法确认', unregistered: '未登记', unsupported: '未接入状态查询', stopped: '容器已停止', error: '状态未确认' }[snapshot.availability];
  return [['预览模式', o?.state === 'switching' && o.targetMode && snapshot.availability === 'observed' ? `${o.mode ?? '未知'} → ${o.targetMode}` : mode], ['预览状态', `${state}${snapshot.availability === 'observed' && o?.healthy === false ? ' · 健康检查未通过' : ''}`]];
}
