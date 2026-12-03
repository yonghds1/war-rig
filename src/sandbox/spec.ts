import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_PREVIEW_PORT, home, read, save } from '../core/config.js';
import type { Sandbox, Workspace } from './types.js';

export const execute = promisify(execFile);
export const stateDir = (ws: Workspace) => join(home, 'workspaces', ws.name);
export const container = (ws: Workspace) => `rig-${ws.name}`;
export const image = (ws: Workspace) => `${container(ws)}:dev`;

export async function confined(root: string, value: string) {
  if (typeof value !== 'string' || isAbsolute(value)) throw new Error('配置路径必须为工作区内的相对路径');
  const base = await realpath(root);
  const target = await realpath(resolve(base, value));
  const rel = relative(base, target);
  if (rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) {
    throw new Error('配置路径超出工作区');
  }
  return target;
}

function validCommand(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string' && item.length > 0 && !item.includes('\0'));
}

export async function readDraft(ws: Workspace) {
  const modern = await read<Sandbox | null>(join(ws.root, '.rig', 'sandbox', 'sandbox.json'), null);
  const draft = modern ?? await read<Sandbox | null>(join(ws.root, '.rig', 'sandbox.json'), null);
  if (draft?.version !== 1) throw new Error('缺少版本为 1 的沙盒草稿');
  return draft;
}

export async function activate(ws: Workspace) {
  const draft = await readDraft(ws);
  const dockerfile = await confined(ws.root, draft.dockerfile);
  if (!(await stat(dockerfile)).isFile()) throw new Error('Dockerfile 必须是文件');
  validateProtectedPaths(draft.protectedPaths);
  // Keep previously active application registration; sandbox drafts cannot change it.
  const previous = await read<Sandbox | null>(join(stateDir(ws), 'sandbox.json'), null);
  await mkdir(stateDir(ws), { recursive: true, mode: 0o700 });
  await copyFile(dockerfile, join(stateDir(ws), 'Dockerfile'));
  await save(stateDir(ws), 'sandbox.json', {
    version: draft.version,
    dockerfile: draft.dockerfile,
    protectedPaths: draft.protectedPaths,
    app: previous?.app,
  });
}

export async function activateApplication(ws: Workspace) {
  await active(ws);
  // Prefer the maintainer's configuration; the Nux draft never writes to dev/app.json.
  for (const path of ['dev/app.json', '.rig/sandbox/app.draft.json', '.rig/sandbox/sandbox.json', '.rig/sandbox.json']) {
    let file: string;
    try { file = await confined(ws.root, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    const value = await read<unknown>(file, undefined);
    const candidate = path.endsWith('sandbox.json') ? (value as Sandbox | null)?.app : value;
    if (candidate === undefined) continue;
    const application = candidate as Sandbox['app'];
    await validateContainerApplication(ws, application);
    await save(stateDir(ws), 'app.json', application);
    return;
  }
  throw new Error('没有可启用的应用接入草稿');
}

function validPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function resolvedAppPorts(application: Sandbox['app'], configuredHostPort = DEFAULT_PREVIEW_PORT): { host: number; container: number }[] {
  if (!application) return [];
  if (application.ports !== undefined) {
    return application.ports.map(item => ({
      host: item.host ?? configuredHostPort,
      container: item.container,
    }));
  }
  if (application.port !== undefined) {
    return [{ host: configuredHostPort, container: application.port }];
  }
  return [];
}

export function previewUrls(application: Sandbox['app'], configuredHostPort = DEFAULT_PREVIEW_PORT): string[] {
  return resolvedAppPorts(application, configuredHostPort).map(item => `http://127.0.0.1:${item.host}`);
}

export async function validateApplication(ws: Workspace, app: Sandbox['app']) {
  if (app !== undefined) {
    if (!app || typeof app !== 'object' || (app.refresh !== undefined && (!app.refresh || typeof app.refresh !== 'object' || Array.isArray(app.refresh)))) {
      throw new Error('应用配置格式无效');
    }
    if (app.port !== undefined && !validPort(app.port)) {
      throw new Error('应用端口 port 必须为 1-65535 的整数');
    }
    if (app.ports !== undefined) {
      if (!Array.isArray(app.ports) || app.ports.some(item => !item || typeof item !== 'object' || !validPort(item.container) || (item.host !== undefined && !validPort(item.host)))) {
        throw new Error('应用端口映射 ports 格式无效');
      }
      const hosts = app.ports.map(item => item.host).filter((host): host is number => host !== undefined);
      if (new Set(hosts).size !== hosts.length) throw new Error('应用端口映射中宿主机端口不能重复');
    }
    if (!(await stat(await confined(ws.root, app.cwd))).isDirectory()) throw new Error('应用执行路径必须是目录');
    for (const command of [app.start, app.stop, app.health, ...Object.values(app.refresh ?? {})]) {
      if (!validCommand(command)) throw new Error('应用命令必须为非空参数数组');
    }
  }
}

export async function validateContainerApplication(ws: Workspace, application: Sandbox['app']) {
  await validateApplication(ws, application);
  if (!application || !/^code(?:\/|$)/.test(application.cwd)) throw new Error('应用 cwd 必须位于 code/ 下；宿主机应用只写入方案说明');
  await confined(await confined(ws.root, 'code'), application.cwd.slice(4).replace(/^\//, ''));
}

export async function registerApplication(ws: Workspace, application: NonNullable<Sandbox['app']>) {
  await active(ws);
  await validateContainerApplication(ws, application);
  await save(stateDir(ws), 'app.json', application);
}

export async function active(ws: Workspace) {
  const spec = await read<Sandbox | null>(join(stateDir(ws), 'sandbox.json'), null);
  if (!spec) throw new Error('请先执行 rig workspace init 和 rig workspace activate');
  const application = await read<Sandbox['app']>(join(stateDir(ws), 'app.json'), undefined);
  return { ...spec, app: application ?? spec.app };
}

export async function running(ws: Workspace) {
  try { return (await execute('docker', ['inspect', '-f', '{{.State.Running}}', container(ws)])).stdout.trim() === 'true'; }
  catch { return false; }
}

export function validateProtectedPaths(paths: string[] | undefined) {
  if (paths === undefined) return;
  if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string' || !path ||
      isAbsolute(path) || path.split(/[\\/]/).some(part => !part || part === '.' || part === '..'))) {
    throw new Error('protectedPaths 必须包含工作区内的相对路径');
  }
}

export async function codeRoot(ws: Workspace) {
  const path = join(ws.root, 'code');
  const info = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') throw new Error('缺少 code/，请将项目源码放入工作区的 code/');
    throw error;
  });
  if (!info.isDirectory()) throw new Error('code/ 必须是实际目录');
  return confined(ws.root, 'code');
}

export async function assertUnprotected(ws: Workspace, spec: Sandbox) {
  const protectedPaths = (spec.protectedPaths ?? []).filter(path => /^code(?:[\\/]|$)/.test(path));
  for (const path of protectedPaths) {
    try { await lstat(join(ws.root, path)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    throw new Error(`开发容器启动受阻。请将 ${path} 排除在工作区挂载范围外`);
  }
}
