import { credentialMounts } from '../core/git-credential.js';
import { syncGitIdentity } from './git-identity.js';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { config, effectivePreviewPort, type Config } from '../core/config.js';
import { anySignal } from '../core/signal.js';
import {
  active,
  agentHomeDir,
  assertUnprotected,
  codeRoot,
  confined,
  container,
  execute,
  image,
  resolvedAppPorts,
  running,
  stateDir,
  validateProtectedPaths,
} from './spec.js';
import type { ContainerInspection, PrepareOptions, Progress, Workspace } from './types.js';

const buildLabel = 'io.rig.dockerfile-sha256';
export const nativeProfile = fileURLToPath(new URL('../../assets/seccomp/codex-native.json', import.meta.url));

export async function inspectEnvironmentObject(args: string[]) {
  try { return (await execute('docker', args, { timeout: 5000 })).stdout.trim(); }
  catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    if (/^Error(?: response from daemon)?:\s*No such (?:object|container|image):/im.test(stderr)) return undefined;
    throw new Error('无法查询 Docker 环境；请检查 Docker 连接与权限');
  }
}

export class EnvironmentMismatch extends Error {}

export async function assertCurrentImage(ws: Workspace, containerImage: string | undefined, detail?: Progress) {
  const tagged = await inspectEnvironmentObject(['image', 'inspect', image(ws)]);
  if (!tagged) {
    if (containerImage) throw new EnvironmentMismatch('工作区镜像标签缺失；请停止工作区后执行 rig workspace rebuild');
    return false;
  }
  const [{ Id: id, Config: imageConfig }] = JSON.parse(tagged);
  const fingerprint = imageConfig?.Labels?.[buildLabel];
  if (fingerprint && /^[a-f0-9]{64}$/.test(fingerprint)) {
    const current = createHash('sha256').update(await readFile(join(stateDir(ws), 'Dockerfile'))).digest('hex');
    if (current !== fingerprint) {
      if (!containerImage) return false;
      throw new EnvironmentMismatch('已启用的 Dockerfile 与镜像不一致；请停止工作区后执行 rig workspace rebuild');
    }
  } else detail?.('现有镜像没有构建指纹；沿用旧安装，执行 rebuild 后可校验版本');
  if (containerImage && id !== containerImage) throw new EnvironmentMismatch('容器使用的镜像不是当前工作区镜像；请停止工作区后执行 rig workspace rebuild');
  return true;
}

export async function nativePolicy(ws: Workspace, settings: Config) {
  return settings.workspaceCodexNativeUserns?.[ws.name] === true
    ? createHash('sha256').update(await readFile(nativeProfile)).digest('hex') : undefined;
}

// Docker materializes the selected profile in SecurityOpt. Check the exact policy,
// not only the label, before accepting work in a configured workspace.
export async function assertNativePolicy(ws: Workspace, target: string, expected: string | undefined) {
  const settings = await config();
  if (!expected && !Object.hasOwn(settings.workspaceCodexNativeUserns ?? {}, ws.name)) return;
  const raw = await inspectEnvironmentObject(['inspect', '-f', '{{json .HostConfig.SecurityOpt}}', target]);
  const options = JSON.parse(raw ?? 'null') as string[] | null;
  const seccomp = options?.filter(value => value.startsWith('seccomp=')) ?? [];
  let match = !expected && !seccomp.length;
  if (expected && seccomp.length === 1) {
    try {
      const loaded = JSON.stringify(JSON.parse(seccomp[0].slice(8)));
      const required = JSON.stringify(JSON.parse(await readFile(nativeProfile, 'utf8')));
      match = loaded === required;
    } catch { /* not the selected policy */ }
  }
  if (!match) throw new EnvironmentMismatch('容器未应用所选 seccomp 策略；请执行 rig workspace recreate 后再验证');
}

export async function recreateContainer(ws: Workspace) {
  const current = await inspectContainer(ws);
  if (current.state === 'docker_unavailable') throw new Error('无法查询 Docker，未替换容器');
  if (current.state === 'running') throw new Error('请先停止 Rig 开发容器再重建；不会重编镜像');
  await active(ws);
  if (!await assertCurrentImage(ws, undefined)) throw new Error('镜像不存在，请使用 rig workspace start 构建');
  if (await inspectEnvironmentObject(['inspect', '-f', '{{.Id}}', container(ws)])) {
    await execute('docker', ['rm', container(ws)], { timeout: 10000 });
  }
  await prepare(ws);
}

async function assertPortBindings(target: string, expected: { host: number; container: number }[]) {
  if (!expected.length) return;
  const raw = await inspectEnvironmentObject(['inspect', '-f', '{{json .HostConfig.PortBindings}}', target]);
  const bindings = JSON.parse(raw ?? 'null') as Record<string, Array<{ HostIp?: string; HostPort?: string }> | null> | null;
  const matched = expected.every(item => {
    const entries = bindings?.[`${item.container}/tcp`];
    return Array.isArray(entries) && entries.some(entry => entry.HostIp === '127.0.0.1' && entry.HostPort === String(item.host));
  });
  if (!matched) {
    throw new EnvironmentMismatch('已有开发容器端口映射与当前应用配置不一致；请停止工作区后执行 rig workspace recreate');
  }
}

export async function prepare(ws: Workspace, options: PrepareOptions = {}) {
  const { phase, detail, signal } = options;
  signal?.throwIfAborted();
  const spec = await active(ws);
  validateProtectedPaths(spec.protectedPaths);
  const settings = await config();
  const ports = resolvedAppPorts(spec.app, effectivePreviewPort(settings, ws.name));
  const source = await codeRoot(ws);
  await assertUnprotected(ws, spec);
  const name = container(ws);
  const policy = await nativePolicy(ws, settings);
  const existing = await inspectEnvironmentObject(['inspect', '-f', '{{json .Mounts}}', name]);
  const gitMounts = await credentialMounts(ws.name);
  if (existing) {
    const mounts = JSON.parse(existing) as { Source: string; Destination: string; RW?: boolean }[];
    const currentGit = mounts.filter(m => m.Destination.startsWith('/run/rig-git/'));
    if (currentGit.length !== gitMounts.length || gitMounts.some(g => !currentGit.some(m => m.Source === g.source && m.Destination === g.target && m.RW === false))) {
      throw new EnvironmentMismatch('Git 凭证挂载已变化，请停止并重建工作区沙盒');
    }
    if (mounts.find(mount => mount.Destination === '/workspace')?.Source !== source) {
      throw new Error('已有开发容器使用旧挂载，请先停止并重建容器');
    }
    const actualAgentHome = mounts.find(mount => mount.Destination === '/rig-agent')?.Source;
    if (actualAgentHome !== agentHomeDir(ws)) {
      throw new EnvironmentMismatch(`开发容器的 Agent 状态目录不匹配：实际 ${actualAgentHome ?? '未挂载'}，预期 ${agentHomeDir(ws)}。请运行 rig workspace stop ${ws.name}，再运行 rig workspace recreate ${ws.name}。`);
    }
    const containerImage = await inspectEnvironmentObject(['inspect', '-f', '{{.Image}}', name]);
    if (!containerImage) throw new Error('容器已变化，请重试');
    await assertCurrentImage(ws, containerImage, detail);
    await assertNativePolicy(ws, name, policy);
    await assertPortBindings(name, ports);
    await syncGitIdentity(ws, settings);
    await ensureMavenSettings(ws, await detectMirrors(signal));
    phase?.('正在检查或启动已有开发容器');
    if (!(await running(ws))) await execute('docker', ['start', name], { signal });
    return;
  }
  const built = await assertCurrentImage(ws, undefined, detail);
  if (!built) {
    phase?.('正在构建开发镜像（构建完成后才会创建容器）');
    await build(ws, detail, signal);
  }
  phase?.('正在创建并启动开发容器');
  signal?.throwIfAborted();
  await syncGitIdentity(ws, settings);
  const mirrors = await detectMirrors(signal);
  await ensureMavenSettings(ws, mirrors);
  await execute('docker', ['run', '-d', '--name', name, '--init', '--add-host', 'host.docker.internal:host-gateway',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    ...(policy ? ['--security-opt', `seccomp=${nativeProfile}`] : []),
    ...ports.flatMap(item => ['-p', `127.0.0.1:${item.host}:${item.container}`]),
    '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
    '--mount', `type=bind,source=${source},target=/workspace`,
    '--mount', `type=bind,source=${agentHomeDir(ws)},target=/rig-agent`,
    ...gitMounts.flatMap(m => ['--mount', `type=bind,source=${m.source},target=${m.target},readonly`]),
    '-e', 'HOME=/rig-agent', '--workdir', '/workspace', '--entrypoint', 'sleep', image(ws), 'infinity'], { signal });
}

// BuildKit output may contain Dockerfile commands or credentials. Show metadata only.
function buildStep(line: string) {
  const match = /^#(\d{1,6})\s+(.*)$/.exec(line);
  if (!match) return;
  const [, number, text] = match;
  const step = /^\[[^\]]*?\b(\d+\/\d+)\] (RUN|COPY|ADD|FROM|WORKDIR|ENV|USER|ARG)\b/.exec(text);
  const status = /^(DONE|CACHED|ERROR)\b/.exec(text)?.[1];
  const label = step ? `执行构建步骤 ${step[1]} (${step[2]})`
    : status === 'DONE' ? '完成' : status === 'CACHED' ? '命中缓存' : status === 'ERROR' ? '失败'
    : /^\[(?:internal|auth)\].*\bload metadata\b/.test(text) ? '正在获取基础镜像信息'
    : /^\[.*\] FROM\b/.test(text) ? '正在准备基础镜像'
    : /^exporting\b/.test(text) ? '正在导出镜像' : undefined;
  if (label) return `Docker #${number} ${label}`;
}

export interface MirrorDecision {
  npmRegistry?: string;
  pipIndex?: string;
  aptMirror: boolean | string;
  mavenCentralMirror: boolean | string;
}

interface MirrorCandidate {
  value?: string;
  url: string;
}

async function probeUrlLatency(url: string, cancellation?: AbortSignal): Promise<number | undefined> {
  const start = performance.now();
  const timeout = AbortSignal.timeout(2000);
  const signal = cancellation ? anySignal([cancellation, timeout]) : timeout;
  try {
    const res = await fetch(url, { method: 'HEAD', signal });
    await res.body?.cancel();
    if (!res.ok) return undefined;
    return performance.now() - start;
  } catch {
    return undefined;
  }
}

async function pickFastestMirror(candidates: MirrorCandidate[], cancellation?: AbortSignal): Promise<string | undefined> {
  const results = await Promise.all(
    candidates.map(async candidate => ({
      value: candidate.value,
      latency: await probeUrlLatency(candidate.url, cancellation),
    })),
  );
  let best: { value?: string; latency: number } | undefined;
  for (const item of results) {
    if (item.latency !== undefined && (!best || item.latency < best.latency)) {
      best = { value: item.value, latency: item.latency };
    }
  }
  return best?.value;
}

export async function detectMirrors(cancellation?: AbortSignal): Promise<MirrorDecision> {
  if (process.env.RIG_FORCE_MIRROR === '1') {
    return {
      npmRegistry: 'https://registry.npmmirror.com',
      pipIndex: 'https://pypi.tuna.tsinghua.edu.cn/simple',
      aptMirror: 'https://mirrors.aliyun.com',
      mavenCentralMirror: 'https://maven.aliyun.com/repository/public',
    };
  }
  if (process.env.RIG_SKIP_MIRROR_PROBE === '1') {
    return { aptMirror: false, mavenCentralMirror: false };
  }
  const [npmRegistry, pipIndex, aptMirror, mavenMirror] = await Promise.all([
    pickFastestMirror([
      { url: 'https://registry.npmjs.org/pnpm' },
      { value: 'https://registry.npmmirror.com', url: 'https://registry.npmmirror.com/pnpm' },
      { value: 'https://mirrors.cloud.tencent.com/npm', url: 'https://mirrors.cloud.tencent.com/npm/pnpm' },
    ], cancellation),
    pickFastestMirror([
      { url: 'https://pypi.org/simple/' },
      { value: 'https://pypi.tuna.tsinghua.edu.cn/simple', url: 'https://pypi.tuna.tsinghua.edu.cn/simple/' },
      { value: 'https://mirrors.aliyun.com/pypi/simple', url: 'https://mirrors.aliyun.com/pypi/simple/' },
    ], cancellation),
    pickFastestMirror([
      { url: 'https://deb.debian.org/debian/dists/bookworm/Release' },
      { value: 'https://mirrors.aliyun.com', url: 'https://mirrors.aliyun.com/debian/dists/bookworm/Release' },
      { value: 'https://mirrors.tuna.tsinghua.edu.cn', url: 'https://mirrors.tuna.tsinghua.edu.cn/debian/dists/bookworm/Release' },
    ], cancellation),
    pickFastestMirror([
      { url: 'https://repo.maven.apache.org/maven2/' },
      { value: 'https://maven.aliyun.com/repository/public', url: 'https://maven.aliyun.com/repository/public/' },
      { value: 'https://mirrors.cloud.tencent.com/nexus/repository/maven-public', url: 'https://mirrors.cloud.tencent.com/nexus/repository/maven-public/' },
    ], cancellation),
  ]);
  return {
    ...(npmRegistry ? { npmRegistry } : {}),
    ...(pipIndex ? { pipIndex } : {}),
    aptMirror: aptMirror ?? false,
    mavenCentralMirror: mavenMirror ?? false,
  };
}

export function prepareBuildDockerfile(raw: string, mirrors: MirrorDecision): string {
  if (!/^\s*FROM\s+(?!scratch\b)/im.test(raw)) return raw;
  const envParts = [
    'NPM_CONFIG_FETCH_TIMEOUT=30000',
    'NPM_CONFIG_FETCH_RETRIES=1',
    'PIP_DEFAULT_TIMEOUT=30',
  ];
  if (mirrors.npmRegistry && !/\bNPM_CONFIG_REGISTRY\s*=/.test(raw)) {
    envParts.push(`NPM_CONFIG_REGISTRY=${mirrors.npmRegistry}`);
  }
  if (mirrors.pipIndex && !/\bPIP_INDEX_URL\s*=/.test(raw)) {
    envParts.push(`PIP_INDEX_URL=${mirrors.pipIndex}`);
  }
  const envLine = `ENV ${envParts.join(' ')}`;
  const aptBase = typeof mirrors.aptMirror === 'string'
    ? mirrors.aptMirror
    : mirrors.aptMirror ? 'https://mirrors.aliyun.com' : undefined;
  const aptLine = aptBase && /\bapt-get\b/i.test(raw)
    ? `RUN (sed -i 's|https\\?://deb.debian.org|${aptBase}|g; s|https\\?://security.debian.org|${aptBase}|g; s|https\\?://archive.ubuntu.com|${aptBase}|g' /etc/apt/sources.list /etc/apt/sources.list.d/*.sources /etc/apt/sources.list.d/*.list 2>/dev/null || true)`
    : undefined;
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    out.push(line);
    if (/^\s*FROM\s+(?!scratch\b)\S+/i.test(line)) {
      out.push(envLine);
      if (aptLine) out.push(aptLine);
    }
  }
  return out.join('\n');
}

export async function ensureMavenSettings(ws: Workspace, mirrors: MirrorDecision) {
  const mavenUrl = typeof mirrors.mavenCentralMirror === 'string'
    ? mirrors.mavenCentralMirror
    : mirrors.mavenCentralMirror ? 'https://maven.aliyun.com/repository/public' : undefined;
  if (!mavenUrl) return;
  const m2Dir = join(agentHomeDir(ws), '.m2');
  await mkdir(m2Dir, { recursive: true, mode: 0o700 });
  const settingsXml = [
    '<settings>',
    '  <mirrors>',
    '    <mirror>',
    '      <id>rig-mirror-central</id>',
    '      <mirrorOf>central</mirrorOf>',
    '      <name>Rig Fastest Maven Central</name>',
    `      <url>${mavenUrl}</url>`,
    '    </mirror>',
    '  </mirrors>',
    '</settings>',
    '',
  ].join('\n');
  await writeFile(join(m2Dir, 'settings.xml'), settingsXml, { mode: 0o600, flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
}

export async function build(ws: Workspace, detail?: Progress, cancellation?: AbortSignal) {
  const context = await mkdtemp(join(tmpdir(), 'rig-build-'));
  const timeout = AbortSignal.timeout(900000);
  const signal = cancellation ? anySignal([cancellation, timeout]) : timeout;
  try {
    const dockerfile = await readFile(join(stateDir(ws), 'Dockerfile'));
    const mirrors = await detectMirrors(signal);
    const preparedDockerfile = prepareBuildDockerfile(dockerfile.toString('utf8'), mirrors);
    if (mirrors.npmRegistry || mirrors.pipIndex || mirrors.aptMirror) {
      detail?.(`已自动启用构建加速源（${[mirrors.npmRegistry && 'npm', mirrors.pipIndex && 'pip', mirrors.aptMirror && 'apt'].filter(Boolean).join('/')}）`);
    }
    await writeFile(join(context, 'Dockerfile'), preparedDockerfile);
    const fingerprint = createHash('sha256').update(dockerfile).digest('hex');
    signal.throwIfAborted();
    const child = spawn('docker', ['build', '--progress=plain', '--label', `${buildLabel}=${fingerprint}`, '-t', image(ws), context], {
      signal, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const start = performance.now();
    let lastNotice = start;
    const seen = new Set<string>();
    const readers = [child.stdout, child.stderr].map(input => createInterface({ input, crlfDelay: Infinity }));
    for (const lines of readers) lines.on('line', line => {
      const step = buildStep(line);
      if (!step || seen.has(step)) return;
      seen.add(step);
      lastNotice = performance.now();
      detail?.(step);
    });
    const heartbeat = setInterval(() => {
      const now = performance.now();
      if (now - lastNotice < 19500) return;
      lastNotice = now;
      detail?.(`镜像仍在构建，已等待 ${Math.floor((now - start) / 1000)} 秒`);
    }, 20000);
    try {
      const failure = await new Promise<string | undefined>(resolve => {
        let launchError: string | undefined;
        child.once('error', error => { launchError = (error as NodeJS.ErrnoException).code; });
        child.once('close', (code, killedBy) => resolve(launchError ?? (code === 0 ? undefined : String(code ?? killedBy))));
      });
      if (timeout.aborted) throw new Error('构建开发镜像超时（15 分钟）');
      cancellation?.throwIfAborted();
      if (failure) throw new Error(`构建开发镜像失败（Docker: ${failure}）；请检查 Docker 和镜像仓库网络`);
    } finally {
      clearInterval(heartbeat);
      for (const lines of readers) lines.close();
    }
  } finally {
    await rm(context, { recursive: true, force: true });
  }
}

function formatCommandError(label: string, error: unknown) {
  const err = error as Error & { stderr?: string; stdout?: string };
  const combined = [err.stderr?.trim(), err.stdout?.trim()].filter(Boolean).join('\n');
  const raw = combined || err.message || '未知错误';
  const detail = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .slice(-15)
    .join(' | ')
    .slice(0, 1500);
  return new Error(`${label}：${detail || '未知错误'}`);
}

async function runHostInfra(ws: Workspace, infra: NonNullable<NonNullable<import('./types.js').Sandbox['app']>['infra']>, action: 'start' | 'stop' | 'health') {
  const command = infra[action];
  if (!command) return;
  const cwd = await confined(ws.root, infra.cwd);
  try {
    await execute(command[0], command.slice(1), { cwd, timeout: 300_000 });
  } catch (error) {
    throw formatCommandError(`宿主机基础设施 ${action} 失败`, error);
  }
}

async function connectContainerToInfraNetworks(ws: Workspace, project: string) {
  try {
    const { stdout: idsOut } = await execute('docker', ['ps', '-q', '--filter', `label=com.docker.compose.project=${project}`], { timeout: 5000 });
    const ids = idsOut.split(/\s+/).map(s => s.trim()).filter(Boolean);
    if (!ids.length) return;
    const { stdout: netsOut } = await execute(
      'docker',
      ['inspect', '-f', '{{range $k, $_ := .NetworkSettings.Networks}}{{$k}} {{end}}', ...ids],
      { timeout: 5000 },
    );
    const networks = new Set(
      netsOut.split(/\s+/).map(s => s.trim()).filter(name => name && !['bridge', 'host', 'none'].includes(name)),
    );
    const target = container(ws);
    for (const net of networks) {
      await execute('docker', ['network', 'connect', net, target], { timeout: 5000 }).catch(error => {
        const msg = String((error as { stderr?: string }).stderr ?? error);
        if (!/already exists|already connected/i.test(msg)) {
          throw error;
        }
      });
    }
  } catch {
    // Non-fatal: host.docker.internal mapped ports remain available as fallback.
  }
}

export async function app(ws: Workspace, operation: 'start' | 'stop' | 'health' | 'refresh', service?: string) {
  const configured = (await active(ws)).app;
  if (!configured) {
    if (operation === 'stop') return;
    throw new Error('未配置应用服务');
  }
  const command = operation === 'refresh'
    ? service && Object.hasOwn(configured.refresh ?? {}, service) && configured.refresh?.[service]
    : configured[operation];
  if (!command) throw new Error('未登记该应用操作');
  const cwd = await confined(ws.root, configured.cwd);
  const source = await codeRoot(ws);
  const appPath = await confined(source, relative(source, cwd));
  if (operation === 'start') {
    if (configured.infra) {
      await runHostInfra(ws, configured.infra, 'start');
      await runHostInfra(ws, configured.infra, 'health');
    }
    await prepare(ws);
    if (configured.infra) {
      await connectContainerToInfraNetworks(ws, configured.infra.project ?? `rig-${ws.name}-infra`);
    }
  } else if (!(await running(ws))) {
    if (operation === 'stop') {
      if (configured.infra) await runHostInfra(ws, configured.infra, 'stop').catch(() => {});
      return;
    }
    throw new Error('开发容器未运行');
  }
  if (operation === 'health' && configured.infra) {
    await runHostInfra(ws, configured.infra, 'health');
  }
  try {
    await execute('docker', ['exec', '--workdir', join('/workspace', relative(source, appPath)),
      container(ws), ...command], { timeout: 900000 });
  } catch (error) {
    throw formatCommandError(`容器应用 ${operation} 失败`, error);
  } finally {
    if (operation === 'stop' && configured.infra) {
      await runHostInfra(ws, configured.infra, 'stop').catch(() => {});
    }
  }
}

export async function cleanApp(ws: Workspace) {
  const configured = (await active(ws).catch(() => undefined))?.app;
  if (configured) {
    await app(ws, 'stop').catch(() => {});
  }
  const project = configured?.infra?.project ?? `rig-${ws.name}-infra`;
  const infraCwd = configured?.infra ? await confined(ws.root, configured.infra.cwd).catch(() => ws.root) : ws.root;
  await execute('docker', ['compose', '--project-name', project, 'down', '-v', '--remove-orphans'], {
    cwd: infraCwd,
    timeout: 120_000,
  }).catch(() => {});
}

export async function refresh(ws: Workspace, service: string) {
  await app(ws, 'refresh', service);
  await app(ws, 'health');
}

export async function inspectContainer(ws: Workspace): Promise<ContainerInspection> {
  try {
    const result = await execute('docker', ['inspect', '-f', '{{if .State.Running}}{{.Id}}{{end}}', container(ws)], { timeout: 5000 });
    const id = result.stdout.trim();
    return id && id !== 'false' ? { state: 'running', id } : { state: 'not_running' };
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    return { state: /^(?:Error(?: response from daemon)?:\s*)?No such (?:object|container):/im.test(stderr) ? 'not_running' : 'docker_unavailable' };
  }
}

export async function runningId(ws: Workspace) {
  const current = await inspectContainer(ws);
  return current.state === 'running' ? current.id : undefined;
}
