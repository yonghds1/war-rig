import { credentialConfig, credentialMounts } from '../core/git-credential.js';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { Config, GitIdentity } from '../core/config.js';
import { agentHomeDir, codeRoot, confined, execute, stateDir } from './spec.js';
import type { Workspace } from './types.js';

const identityFile = '.rig-git-identity';
const include = `\n# Rig managed Git identity\n[include]\n\tpath = ${identityFile}\n`;

export async function resolveGitIdentity(settings: Config, workspace: string) {
  const local = settings.workspaceGit?.[workspace];
  if (local) return { identity: local, source: '工作区配置' };
  if (settings.git) return { identity: settings.git, source: 'Rig 全局配置' };
  const read = async (key: string) => {
    try {
      const { stdout } = await execute('git', ['config', '--global', '--includes', '--get', key], { timeout: 2000 });
      return stdout.trim();
    } catch { return ''; }
  };
  const [name, email] = await Promise.all([read('user.name'), read('user.email')]);
  if (name && email && !/[\x00-\x1f\x7f<>]/.test(name + email)) {
    return { identity: { name, email }, source: '宿主 Git 全局配置' };
  }
  return { identity: undefined, source: '容器与仓库配置' };
}

function identityConfig(identity: GitIdentity) {
  const quote = (value: string) => `"${value.replace(/[\\"]/g, '\\$&').replaceAll('\t', '\\t')}"`;
  if ([identity.name, identity.email].some(value => !value?.trim() || /[\x00-\x1f\x7f<>]/.test(value))) {
    throw new Error('Git 提交身份包含无效字符或空值');
  }
  return `[user]\n\tname = ${quote(identity.name)}\n\temail = ${quote(identity.email)}\n`;
}

async function readConfig(path: string) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 1024 * 1024) throw new Error('沙盒 Git 配置不是普通文件或超过大小限制');
      return await file.readFile('utf8');
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

async function replace(path: string, text: string) {
  const temp = `${path}.${randomUUID()}`;
  await writeFile(temp, text, { flag: 'wx', mode: 0o600 });
  try { await rename(temp, path); }
  finally { await rm(temp, { force: true }); }
}

// Only regular repositories inside the mounted tree; linked worktrees can point outside it.
async function repositoryIncludes(ws: Workspace, fallback?: GitIdentity) {
  const root = await codeRoot(ws).catch(() => undefined);
  if (!root) return { text: '', count: 0 };
  const entries = await readdir(root, { withFileTypes: true });
  let text = '', count = 0;
  for (const repo of [root, ...entries.filter(entry => entry.isDirectory() && entry.name !== '.git').map(entry => join(root, entry.name))]) {
    if (!(await lstat(join(repo, '.git')).catch(() => undefined))?.isDirectory()) continue;
    // A full Git config read is needed for hasconfig:remote.*.url conditions.
    // Only global-scope identity values may cross the host/container boundary.
    const result = await execute('git', ['-C', repo, 'config', '--includes', '--show-scope', '--null', '--get-regexp', '^user\\.(name|email)$'], { timeout: 2000 }).catch(() => undefined);
    if (!result) continue;
    const fields = result.stdout.split('\0');
    let name = fallback?.name, email = fallback?.email;
    for (let i = 0; i + 1 < fields.length; i += 2) {
      if (fields[i] !== 'global') continue;
      const [key, value] = fields[i + 1].split('\n', 2);
      if (!value?.trim() || /[\x00-\x1f\x7f<>]/.test(fields[i + 1].slice(key.length + 1))) continue;
      if (key === 'user.name') name = value;
      if (key === 'user.email') email = value;
    }
    if (!name || !email || (name === fallback?.name && email === fallback?.email)) continue;
    const path = ['/workspace', ...relative(root, repo).split(sep).filter(Boolean), '.git'].join('/');
    if (/[\x00-\x1f\x7f]/.test(path)) continue;
    const pattern = path.replace(/[\\*?\[\]]/g, '\\$&').replace(/[\\"]/g, '\\$&');
    const file = `.rig-git-repo-${count++}`;
    text += `[includeIf "gitdir:${pattern}"]\n\tpath = ${file}\n`;
    await replace(join(agentHomeDir(ws), file), identityConfig({ name, email }));
  }
  return { text, count };
}

export async function projectGitPath(ws: Workspace, path: string) {
  const root = await codeRoot(ws);
  const repo = await confined(root, path);
  const key = relative(root, repo).split(sep).join('/') || '.';
  if (/[\x00-\x1f\x7f]/.test(key) || !(await lstat(join(repo, '.git'))).isDirectory()) {
    throw new Error('项目必须是工作区 code/ 内具有独立 .git 目录的仓库');
  }
  return key;
}

async function sync(ws: Workspace, settings: Config) {
  const { identity } = await resolveGitIdentity(settings, ws.name);
  const dir = agentHomeDir(ws);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new Error('沙盒 Git HOME 必须是目录');
  const global = join(dir, '.gitconfig');
  const managed = join(dir, identityFile);
  const repos = settings.workspaceGit?.[ws.name] || settings.git
    ? { text: '', count: 0 } : await repositoryIncludes(ws, identity);
  for (const [key, project] of Object.entries(Object.hasOwn(settings.projectGit ?? {}, ws.name) ? settings.projectGit![ws.name] : {})) {
    if (await projectGitPath(ws, key).catch(() => undefined) !== key) continue;
    const path = key === '.' ? '/workspace/.git' : `/workspace/${key}/.git`;
    const pattern = path.replace(/[\\*?\[\]]/g, '\\$&').replace(/[\\"]/g, '\\$&');
    const file = `.rig-git-repo-${repos.count++}`;
    repos.text += `[includeIf "gitdir:${pattern}"]\n\tpath = ${file}\n`;
    await replace(join(dir, file), identityConfig(project));
  }
  for (const entry of await readdir(dir)) {
    if (/^\.rig-git-repo-\d+$/.test(entry) && Number(entry.slice('.rig-git-repo-'.length)) >= repos.count) {
      await rm(join(dir, entry), { force: true });
    }
  }
  const credentials = credentialConfig((await credentialMounts(ws.name)).map(m => m.target));
  if (!identity && !repos.text && !credentials) { await rm(managed, { force: true }); return; }
  const existing = await readConfig(global);
  const expected = (identity ? identityConfig(identity) : '') + repos.text + credentials;
  if (await readConfig(managed) !== expected) await replace(managed, expected);
  if (!existing.includes(include)) await replace(global, existing + include);
}

const pending = new Map<string, Promise<void>>();
export async function syncGitIdentity(ws: Workspace, settings: Config) {
  const key = stateDir(ws);
  const operation = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(() => sync(ws, settings));
  pending.set(key, operation);
  try { await operation; }
  finally { if (pending.get(key) === operation) pending.delete(key); }
}

export async function gitIdentityStatus(ws: Workspace, settings: Config) {
  const { identity, source } = await resolveGitIdentity(settings, ws.name);
  if (!identity) return source;
  const dir = agentHomeDir(ws);
  const synced = await (async () => (await readConfig(join(dir, '.gitconfig'))).includes(include) &&
    (await readConfig(join(dir, identityFile))).startsWith(identityConfig(identity)))().catch(() => false);
  return `${source} · ${synced ? '默认身份已同步' : '等待同步'}`;
}
