import { credentialHelper, credentialMounts } from '../core/git-credential.js';
import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_PREVIEW_PORT, home, read, save } from '../core/config.js';
import type { Sandbox, Workspace } from './types.js';

export const execute = promisify(execFile);
export const stateDir = (ws: Workspace) => join(home, 'workspaces', ws.name);
export const agentHomeDir = (ws: Workspace) => join(stateDir(ws), 'agent-home');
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
  for (const path of ['dev/app.json', '.rig/sandbox/sandbox.json', '.rig/sandbox.json']) {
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
      if (app.ports.length > 1 && app.ports.some(item => item.host === undefined)) {
        throw new Error('多端口映射 ports 超过 1 项时，请为每项显式指定宿主机端口 host');
      }
      const hosts = app.ports.map(item => item.host).filter((host): host is number => host !== undefined);
      if (new Set(hosts).size !== hosts.length) throw new Error('应用端口映射中宿主机端口不能重复');
    }
    if (!(await stat(await confined(ws.root, app.cwd))).isDirectory()) throw new Error('应用执行路径必须是目录');
    for (const command of [app.start, app.stop, app.health, ...(app.status === undefined ? [] : [app.status]), ...Object.values(app.refresh ?? {})]) {
      if (!validCommand(command)) throw new Error('应用命令必须为非空参数数组');
    }
    if (app.infra !== undefined) {
      if (!app.infra || typeof app.infra !== 'object' || Array.isArray(app.infra)) {
        throw new Error('应用宿主基础设施 infra 格式无效');
      }
      if (!(await stat(await confined(ws.root, app.infra.cwd))).isDirectory()) {
        throw new Error('应用宿主基础设施 infra.cwd 必须是工作区内的目录');
      }
      if (!validCommand(app.infra.start) || !validCommand(app.infra.stop) ||
          (app.infra.health !== undefined && !validCommand(app.infra.health))) {
        throw new Error('应用宿主基础设施 infra 命令必须为非空参数数组');
      }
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

export async function inspectCodeDir(ws: Workspace): Promise<{ exists: boolean; hasCode: boolean; entries: string[] }> {
  const path = join(ws.root, 'code');
  const info = await lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (!info) return { exists: false, hasCode: false, entries: [] };
  if (!info.isDirectory()) throw new Error('code/ 必须是实际目录');
  const dir = await confined(ws.root, 'code');
  const entries = (await readdir(dir)).filter(name => name !== '.DS_Store' && name !== '.gitkeep');
  return { exists: true, hasCode: entries.length > 0, entries };
}

function validateGitUrl(raw: string) {
  const url = raw.trim();
  if (!url || url.startsWith('-') || /[\r\n\0]/.test(url)) {
    throw new Error('Git 仓库地址无效');
  }
  if (/^file:\/\//i.test(url) || url.startsWith('/') || url.startsWith('.')) {
    throw new Error('仅支持远程 Git 仓库地址');
  }
  return url;
}

function validateGitBranch(raw: string) {
  const branch = raw.trim();
  if (!branch) return undefined;
  if (branch.startsWith('-') || /[\r\n\0]/.test(branch)) {
    throw new Error(`Git 分支名无效：${branch}`);
  }
  return branch;
}

function resolveCloneDir(url: string, rawDir?: string) {
  const explicit = rawDir?.trim();
  const candidate = explicit || url.replace(/\/+$/, '').split(/[/:]/).pop()?.replace(/\.git$/i, '') || '';
  if (!candidate || candidate === '.' || candidate === '..' || !/^[a-zA-Z0-9._-]+$/.test(candidate)) {
    throw new Error('无法确定有效的目标目录名，请明确指定仅包含字母、数字、点、下划线或短横线的目录名');
  }
  return candidate;
}

export async function cloneCodeRepo(
  ws: Workspace,
  options: { url: string; branch?: string; dir?: string },
): Promise<{ dir: string; branch?: string }> {
  const url = validateGitUrl(options.url);
  const branch = options.branch ? validateGitBranch(options.branch) : undefined;
  const targetDir = resolveCloneDir(url, options.dir);
  const codePath = join(ws.root, 'code');
  const existingCode = await lstat(codePath).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (!existingCode) {
    await mkdir(codePath, { recursive: true });
  }
  const root = await codeRoot(ws);
  const targetPath = join(root, targetDir);
  const targetExists = await lstat(targetPath).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (targetExists) {
    throw new Error(`目标目录 code/${targetDir} 已存在，请更换目录名或先清理后再试`);
  }
  const cloneTimeoutMs = 600_000;
  const mounts = /^https?:\/\//i.test(url) ? await credentialMounts(ws.name) : [];
  const credentialArgs = mounts.length ? ['-c', 'credential.useHttpPath=true', '-c', 'credential.helper=', '-c', `credential.helper=${credentialHelper(mounts.map(m => m.source))}`] : [];
  const args = [...credentialArgs, 'clone', ...(branch ? ['--branch', branch] : []), '--', url, targetPath];
  try {
    await execute('git', args, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      timeout: cloneTimeoutMs,
    });
  } catch (error) {
    await rm(targetPath, { recursive: true, force: true }).catch(() => {});
    const err = error as Error & { stderr?: string; killed?: boolean; signal?: string; code?: string | number };
    const detail = (err.stderr || err.message || '未知错误')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .slice(-4)
      .join(' | ')
      .slice(0, 400);
    if (err.killed || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT') {
      throw new Error(`Git 克隆超时（超过 ${cloneTimeoutMs / 1000} 秒，可能仓库较大或网络较慢）${detail ? `：${detail}` : ''}`);
    }
    throw new Error(`Git 克隆失败：${detail || '未知错误'}`);
  }
  return { dir: targetDir, branch };
}
