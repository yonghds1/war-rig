import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { credentialMounts } from '../core/git-credential.js';
import { prepare } from './docker.js';
import { active, agentHomeDir, assertUnprotected, codeRoot, container, execute } from './spec.js';
import type { Workspace } from './types.js';

export type ShellOptions = { start?: boolean; shell?: string };
export function parseShellArgs(args: string[]) {
  let name: string | undefined;
  const options: ShellOptions = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--start') options.start = true;
    else if (arg === '--shell') {
      const value = args[++i];
      if (!value || value.startsWith('-') || value.includes('\0')) throw new Error('--shell 需要可执行文件路径');
      options.shell = value;
    } else if (!arg.startsWith('-') && !name) name = arg;
    else throw new Error('用法：rig workspace shell [name] [--start] [--shell executable]');
  }
  return { name, options };
}

export async function terminalTarget(ws: Workspace, options: ShellOptions = {}) {
  if (options.start) await prepare(ws, { phase: console.error, detail: console.error });
  const spec = await active(ws);
  await assertUnprotected(ws, spec);
  let info;
  try { [info] = JSON.parse((await execute('docker', ['container', 'inspect', container(ws)], { timeout: 5000 })).stdout); }
  catch { throw new Error('无法连接开发容器；请检查 Docker，或使用 rig workspace shell --start'); }
  if (!info.State?.Running) throw new Error('开发容器未运行；使用 --start 启动后打开');
  if (!/^[a-f0-9]{64}$/.test(info.Id) || !info.Config?.User || /^(?:0|root)(?::|$)/.test(info.Config.User) || info.HostConfig?.Privileged !== false) throw new Error('沙盒终端拒绝 root 或特权容器');
  const expected = new Map([
    ['/workspace', { source: await codeRoot(ws), rw: true }],
    ['/rig-agent', { source: agentHomeDir(ws), rw: true }],
    ...(await credentialMounts(ws.name)).map(m => [m.target, { source: m.source, rw: false }] as const),
  ]);
  if (!Array.isArray(info.Mounts) || info.Mounts.length !== expected.size) throw new Error('容器挂载与当前工作区授权不一致，请停止并重建容器');
  for (const m of info.Mounts) {
    const match = expected.get(m.Destination);
    if (!match || m.Type !== 'bind' || m.Source !== match.source || m.RW !== match.rw || m.Propagation !== 'rprivate') throw new Error('容器挂载与当前工作区授权不一致');
    expected.delete(m.Destination);
  }
  return info.Id as string;
}

// Fixed bootstrap only; user executable is always passed as a separate argv element.
const defaultShell = 'if command -v bash >/dev/null 2>&1; then exec bash -i; else exec sh -i; fi';
export function terminalArgs(id: string, shell?: string) {
  if (shell && (shell.startsWith('-') || shell.includes('\0'))) throw new Error('无效 Shell 可执行文件');
  return ['exec', '-it', '--workdir', '/workspace', '--env', 'TERM=xterm-256color', id,
    ...(shell ? [shell] : ['/bin/sh', '-c', defaultShell])];
}

export async function attachTerminal(ws: Workspace, options: ShellOptions = {}) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('workspace shell 需要交互终端（stdin/stdout 均为 TTY）');
  const id = await terminalTarget(ws, options);
  return new Promise<number>((resolve, reject) => {
    const child = spawn('docker', terminalArgs(id, options.shell), { stdio: 'inherit' });
    const interrupt = () => {}; // Docker owns interactive Ctrl+C while attached.
    const terminate = () => { child.kill('SIGTERM'); };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    const cleanup = () => { process.off('SIGINT', interrupt); process.off('SIGTERM', terminate); };
    child.once('error', error => { cleanup(); reject(error); });
    child.once('exit', (code, signal) => { cleanup(); resolve(code ?? (signal === 'SIGINT' ? 130 : 143)); });
  });
}

export async function openTerminal(ws: Workspace, size: { cols: number; rows: number }, onData: (data: string) => void, onExit: (code: number) => void) {
  let ptyModule: typeof import('node-pty');
  try { ptyModule = await import('node-pty'); }
  catch { throw new Error('缺少 node-pty；请重新安装依赖。CLI workspace shell 仍可使用。'); }
  const id = await terminalTarget(ws);
  const token = randomUUID();
  const marker = `/rig-agent/.rig-terminal-${token}`;
  // The interactive shell is session leader on Docker's exec TTY. Store only its
  // own PID; cleanup never uses a process-name match or touches another terminal.
  const bootstrap = `umask 077; printf '%s' "$$" > '${marker}'; ${defaultShell}`;
  const args = terminalArgs(id);
  args.splice(args.length - 3, 3, '/bin/sh', '-c', bootstrap);
  args.splice(2, 0, '--env', `RIG_TERMINAL_SESSION=${token}`);
  const proc = ptyModule.spawn('docker', args, { name: 'xterm-256color', cols: size.cols, rows: size.rows, env: { ...process.env, TERM: 'xterm-256color' } });
  let closed = false;
  let exited = false;
  const data = proc.onData(onData);
  const exit = proc.onExit(event => { exited = true; onExit(event.exitCode); });
  return {
    write: (text: string) => { if (!closed && !exited) proc.write(text); },
    resize: (cols: number, rows: number) => { if (!closed && !exited) proc.resize(cols, rows); },
    pause: () => { if (!closed && !exited) proc.pause(); }, resume: () => { if (!closed && !exited) proc.resume(); },
    close: async () => {
      if (closed) return;
      closed = true;
      data.dispose(); exit.dispose();
      try {
        await execute('docker', ['exec', id, 'sh', '-c',
          `p=$(cat '${marker}' 2>/dev/null) || exit 0; rm -f '${marker}'; case "$p" in ''|*[!0-9]*) exit 1;; esac; tr '\\000' '\\n' < /proc/"$p"/environ 2>/dev/null | grep -qx 'RIG_TERMINAL_SESSION=${token}' || exit 0; test "$(ps -o sid= -p "$p" | tr -d ' ')" = "$p" || exit 0; /bin/kill -HUP -- -"$p" 2>/dev/null || kill -HUP "$p" 2>/dev/null || true`], { timeout: 3000 });
      } finally { try { proc.kill(); } catch { /* already exited */ } }
    },
  };
}
export type TerminalConnection = Awaited<ReturnType<typeof openTerminal>>;
