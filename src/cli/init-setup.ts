import { resolveGitIdentity } from '../sandbox/git-identity.js';
import { realpath, stat } from 'node:fs/promises';
import { basename, relative, isAbsolute, sep } from 'node:path';
import { chooseChannel } from '../channels/index.js';
import { home, save, type Config } from '../core/config.js';
import { prompt } from '../core/prompt.js';

export async function addWorkspace(settings: Config, name: string, path: string, select = false) {
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name) || Object.hasOwn(settings.workspaces, name)) throw new Error('工作区名称无效或已存在');
  const root = await realpath(path);
  const rigHome = await realpath(home).catch(() => home);
  const inside = relative(root, rigHome);
  if (!inside || (!isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${sep}`))) {
    throw new Error('工作区不能包含 Rig 的宿主配置目录');
  }
  if (!(await stat(root)).isDirectory()) throw new Error('工作区必须是目录');
  settings.workspaces[name] = root;
  if (select || !settings.current) settings.current = name;
  if (settings.workspaceCodexDockerBoundary?.[name] === undefined && !settings.workspaceCodexNativeUserns?.[name]) {
    settings.workspaceCodexDockerBoundary = { ...settings.workspaceCodexDockerBoundary, [name]: true };
  }
  await save(home, 'config.json', settings);
}

export function gitIdentity(name: string | undefined, email: string | undefined) {
  if (!name?.trim() || !email?.trim() || [name, email].some(value => /[\r\n<>]/.test(value))) {
    throw new Error('Git 姓名和邮箱不能为空，且不能包含 < > 或换行');
  }
  return { name: name.trim(), email: email.trim() };
}

export async function setupOptional(settings: Config, skipChannel: boolean, ask = prompt) {
  const root = await realpath(process.cwd());
  const existing = Object.entries(settings.workspaces).find(([, path]) => path === root)?.[0];
  if (existing) {
    settings.current = existing;
    await save(home, 'config.json', settings);
  } else {
    const base = basename(root).toLowerCase().replace(/[^a-z0-9]+/g, '-')
      .slice(0, 36).replace(/^-+|-+$/g, '') || 'workspace';
    let name = base;
    for (let suffix = 2; Object.hasOwn(settings.workspaces, name); suffix++) {
      name = `${base}-${suffix}`;
    }
    await addWorkspace(settings, name, root, true);
  }
  console.log(`当前工作区 ${settings.current}（${root}）`);
  const { source } = await resolveGitIdentity(settings, settings.current!);
  console.log(`Git 提交身份 · ${source}`);
  if (settings.previewPort === undefined) {
    console.log('本机预览端口默认 8080（可用 rig workspace preview <port> 调整）');
  }
  if (!skipChannel) await chooseChannel(settings, ask);
}
