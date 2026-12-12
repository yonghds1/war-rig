import { spawn } from 'node:child_process';
import { lstat, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { codeRoot, confined, execute } from './spec.js';
import type { Workspace } from './types.js';

export type ProjectStatus = {
  name: string;
  path: string;
  branch?: string;
  head?: string;
  subject?: string;
  dirty?: boolean;
  ahead?: number;
  behind?: number;
  upstream?: string;
  isGit: boolean;
};

export type ProjectSnapshot = {
  checkedAt: string;
  availability: 'observed' | 'empty' | 'missing_code' | 'error';
  projects: ProjectStatus[];
};

const MAX_PROJECTS = 64;
const MAX_OUTPUT = 4096;
const IGNORED_DIRS = new Set(['node_modules', 'dist', 'build', 'target']);

function clean(value: string | undefined, limit = 160) {
  return value?.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, limit) || undefined;
}

async function git(repo: string, args: string[]) {
  const { stdout } = await execute('git', ['-C', repo, ...args], { timeout: 2500, maxBuffer: MAX_OUTPUT });
  return clean(stdout, MAX_OUTPUT) ?? '';
}

async function isDirectory(path: string) {
  try { return (await lstat(path)).isDirectory(); } catch { return false; }
}

async function isGitDirectory(path: string) {
  try { await git(path, ['rev-parse', '--git-dir']); return true; } catch { return false; }
}

type GitStatusInfo = {
  branch?: string;
  head?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  dirty?: boolean;
};

// Stream porcelain v2 headers so large dirty working trees never trip maxBuffer or misreport as clean.
function readGitStatus(repo: string): Promise<GitStatusInfo> {
  return new Promise(resolve => {
    const info: GitStatusInfo = {};
    let settled = false;
    let buffer = '';
    let stoppedEarly = false;
    const child = spawn('git', ['-C', repo, 'status', '--porcelain=v2', '--branch'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const finish = (complete: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!complete && info.dirty === undefined) info.dirty = undefined;
      resolve(info);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(false);
    }, 2500);
    timer.unref?.();

    const handleLine = (raw: string) => {
      const line = raw.replace(/\r$/, '');
      if (!line) return;
      if (line.startsWith('# ')) {
        const rest = line.slice(2);
        if (rest.startsWith('branch.oid ')) {
          const oid = clean(rest.slice('branch.oid '.length), 64);
          if (oid && oid !== '(initial)') info.head = oid.slice(0, 8);
        } else if (rest.startsWith('branch.head ')) {
          const head = clean(rest.slice('branch.head '.length));
          if (head) info.branch = head === '(detached)' ? 'detached' : head;
        } else if (rest.startsWith('branch.upstream ')) {
          const upstream = clean(rest.slice('branch.upstream '.length));
          if (upstream) info.upstream = upstream;
        } else if (rest.startsWith('branch.ab ')) {
          const match = rest.slice('branch.ab '.length).match(/^\+(\d+)\s+-(\d+)$/);
          if (match) { info.ahead = Number(match[1]); info.behind = Number(match[2]); }
        }
        return;
      }
      info.dirty = true;
      if (!stoppedEarly) {
        stoppedEarly = true;
        child.stdout.destroy();
        child.kill('SIGTERM');
        finish(true);
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stoppedEarly) return;
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        handleLine(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        if (stoppedEarly) return;
        index = buffer.indexOf('\n');
      }
    });
    child.on('error', () => finish(false));
    child.on('close', code => {
      if (buffer) handleLine(buffer);
      if (code === 0 && info.dirty === undefined) info.dirty = false;
      finish(code === 0 || stoppedEarly);
    });
  });
}

async function readProject(root: string, path: string): Promise<ProjectStatus> {
  const repo = await confined(root, path);
  const info = await readGitStatus(repo);
  return {
    name: basename(path),
    path,
    isGit: true,
    ...(info.branch ? { branch: info.branch } : {}),
    ...(info.head ? { head: info.head } : {}),
    ...(info.dirty !== undefined ? { dirty: info.dirty } : {}),
    ...(info.upstream ? { upstream: info.upstream } : {}),
    ...(info.ahead !== undefined ? { ahead: info.ahead, behind: info.behind } : {}),
  };
}

async function findProjects(root: string) {
  const gitPaths: string[] = [];
  const plainDirs: string[] = [];
  const visit = async (path: string, depth: number): Promise<boolean> => {
    if (gitPaths.length >= MAX_PROJECTS || !(await isDirectory(join(root, path)))) return false;
    if (await isGitDirectory(await confined(root, path))) {
      gitPaths.push(path);
      return true;
    }
    if (depth >= 2) return false;
    const entries = await readdir(await confined(root, path), { withFileTypes: true });
    let foundNested = false;
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        if (await visit(join(path, entry.name), depth + 1)) foundNested = true;
      }
      if (gitPaths.length >= MAX_PROJECTS) break;
    }
    return foundNested;
  };
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) {
      const hasGit = await visit(entry.name, 1);
      if (!hasGit) plainDirs.push(entry.name);
    }
    if (gitPaths.length >= MAX_PROJECTS) break;
  }
  return { gitPaths, plainDirs: plainDirs.slice(0, Math.max(0, MAX_PROJECTS - gitPaths.length)) };
}

export async function readProjectSnapshot(ws: Workspace): Promise<ProjectSnapshot> {
  const checkedAt = new Date().toISOString();
  try {
    const codePath = join(ws.root, 'code');
    const codeStat = await lstat(codePath).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
    if (!codeStat) return { checkedAt, availability: 'missing_code', projects: [] };
    const root = await codeRoot(ws);
    const { gitPaths, plainDirs } = await findProjects(root);
    const gitProjects = await Promise.all(gitPaths.map(path => readProject(root, path)));
    const plainProjects: ProjectStatus[] = plainDirs.map(name => ({ name, path: name, isGit: false }));
    const projects = [...gitProjects, ...plainProjects];
    return { checkedAt, availability: projects.length ? 'observed' : 'empty', projects };
  } catch {
    return { checkedAt, availability: 'error', projects: [] };
  }
}

export function projectStatusLabel(project: ProjectStatus) {
  if (!project.isGit) return '普通目录';
  const branch = project.branch ?? '未确认';
  const state = project.dirty === true ? '有改动' : project.dirty === false ? '干净' : '状态未确认';
  const sync = [project.ahead ? `↑${project.ahead}` : '', project.behind ? `↓${project.behind}` : ''].filter(Boolean).join('');
  return `${branch} · ${state}${sync ? ` · ${sync}` : ''}`;
}
