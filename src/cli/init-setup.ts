import { realpath, stat } from 'node:fs/promises';
import { basename, relative, isAbsolute, sep } from 'node:path';
import { home, parsePreviewPort, save, type Config } from '../core/config.js';
import { chooseChannel, prompt } from '../channels/wecom/setup.js';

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
  await save(home, 'config.json', settings);
}

export function gitIdentity(name: string | undefined, email: string | undefined) {
  if (!name?.trim() || !email?.trim() || [name, email].some(value => /[\r\n<>]/.test(value))) {
    throw new Error('Git 姓名和邮箱不能为空，且不能包含 < > 或换行');
  }
  return { name: name.trim(), email: email.trim() };
}

async function detectHostGitIdentity(): Promise<{ name: string; email: string } | undefined> {
  try {
    const { execute } = await import('../sandbox/index.js');
    const [nameRes, emailRes] = await Promise.all([
      execute('git', ['config', '--get', 'user.name'], { timeout: 2000 }),
      execute('git', ['config', '--get', 'user.email'], { timeout: 2000 }),
    ]);
    const name = nameRes.stdout.trim();
    const email = emailRes.stdout.trim();
    if (name && email && !/[\r\n<>]/.test(name) && !/[\r\n<>]/.test(email)) {
      return { name, email };
    }
  } catch { /* ignore when git or host config is absent */ }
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
  if (process.stdin.isTTY && process.stdout.isTTY) {
    if (!settings.git) {
      const hostGit = await detectHostGitIdentity();
      while (true) {
        const name = (await ask(hostGit
          ? `默认 Git 提交身份（检测到宿主配置 ${hostGit.name} <${hostGit.email}>，输入 y 复用、回车跳过沿用仓库配置，或直接输入新姓名）: `
          : '默认 Git 提交姓名（回车跳过，沿用仓库配置）: ')).trim();
        if (!name) break;
        if (hostGit && /^(?:y|yes)$/i.test(name)) {
          await save(home, 'config.json', { ...settings, git: hostGit });
          settings.git = hostGit;
          break;
        }
        const email = (await ask('默认 Git 提交邮箱（回车取消本次设置）: ')).trim();
        if (!email) {
          console.log('未填写邮箱，已跳过 Git 配置');
          break;
        }
        try {
          const git = gitIdentity(name, email);
          await save(home, 'config.json', { ...settings, git });
          settings.git = git;
          break;
        } catch (error) { console.error(error instanceof Error ? error.message : String(error)); }
      }
    }
    if (settings.previewPort === undefined) {
      while (true) {
        const raw = (await ask('本机预览端口（默认 8080，回车使用默认）: ')).trim();
        if (!raw) break;
        try {
          const previewPort = parsePreviewPort(raw);
          await save(home, 'config.json', { ...settings, previewPort });
          settings.previewPort = previewPort;
          break;
        } catch (error) { console.error(error instanceof Error ? error.message : String(error)); }
      }
    }
  }
  if (!skipChannel) await chooseChannel(settings, ask);
}
