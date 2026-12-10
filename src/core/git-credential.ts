import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { home } from './config.js';

const hash = (key: string) => createHash('sha256').update(key).digest('hex');
export function projectUrl(value: string) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname.split('/').filter(Boolean).length < 2) throw new Error('需要不含凭证的 HTTP GitLab 项目 URL');
  return url.href;
}
export const credentialRoot = (workspace?: string) => join(home, 'git-credentials', workspace === undefined ? 'global' : `ws-${hash(workspace)}`);
const globalProject = (url: string) => join(credentialRoot(), hash(url));
const authorization = (workspace: string, url: string) => join(credentialRoot(workspace), `${hash(url)}.allow`);
async function atomic(path: string, text: string) {
  const temp = `${path}.${randomUUID()}`;
  await writeFile(temp, text, { flag: 'wx', mode: 0o600 });
  try { await rename(temp, path); } finally { await rm(temp, { force: true }); }
}
export async function configureCredential(workspace: string | undefined, value: string, username: string, token: string) {
  const url = projectUrl(value);
  if (!username || !token || /[\x00-\x20\x7f]/.test(username + token)) throw new Error('用户名及令牌不能为空或包含空白字符');
  const dir = workspace === undefined ? globalProject(url) : credentialRoot(workspace);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const parsed = new URL(url);
  parsed.username = encodeURIComponent(username); parsed.password = encodeURIComponent(token);
  await atomic(join(dir, `${hash(url)}.git`), `${parsed.href}\n`);
}
export async function removeCredential(workspace: string | undefined, value: string) {
  const url = projectUrl(value);
  await rm(join(workspace === undefined ? globalProject(url) : credentialRoot(workspace), `${hash(url)}.git`), { force: true });
}
export async function inheritCredential(workspace: string, value: string, enabled: boolean) {
  const url = projectUrl(value), file = authorization(workspace, url);
  if (!enabled) { await rm(file, { force: true }); return; }
  await lstat(join(globalProject(url), `${hash(url)}.git`));
  await mkdir(credentialRoot(workspace), { recursive: true, mode: 0o700 });
  await atomic(file, `${url}\n`);
}
export async function credentialMounts(workspace: string) {
  const root = credentialRoot(workspace);
  const entries = await readdir(root).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return []; throw err; });
  if (!entries.length) return [];
  const result = [{ source: root, target: '/run/rig-git/local' }];
  for (const file of entries.sort()) {
    if (!/^[a-f0-9]{64}\.allow$/.test(file)) continue;
    const url = projectUrl((await readFile(join(root, file), 'utf8')).trim());
    if (`${hash(url)}.allow` !== file) throw new Error('无效 Git 凭证授权记录');
    result.push({ source: globalProject(url), target: `/run/rig-git/${hash(url)}` });
  }
  return result;
}
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export function credentialHelper(dirs: string[]) {
  // Git supplies the credential request on stdin. Never forward store or erase.
  return `!f() { [ "$1" = get ] || return 0; request=$(cat); printf '%s\\n' "$request" | grep -q '^path=..' || return 0; for dir in ${dirs.map(quote).join(' ')}; do for file in "$dir"/*.git; do [ -f "$file" ] || continue; answer=$(printf '%s\\n\\n' "$request" | git credential-store --file="$file" get) || continue; if [ -n "$answer" ]; then printf '%s\\n' "$answer"; return; fi; done; done; }; f`;
}
export function credentialConfig(dirs: string[]) {
  return dirs.length ? `[credential]\n\tuseHttpPath = true\n\thelper =\n\thelper = ${JSON.stringify(credentialHelper(dirs))}\n` : '';
}
