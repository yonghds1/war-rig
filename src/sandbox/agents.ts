import { modelProbeFailure, probeBudgetSeconds, recentProbe } from './probe-policy.js';
import { syncGitIdentity } from './git-identity.js';
import { credentialMounts } from '../core/git-credential.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { AgentConfigError, hostCodex, relayKey, startCodexRelay } from '../agents/codex-relay.js';
import { mcpRelayKey, startMcpRelay } from '../agents/mcp-relay.js';
import { agentText, runAgent, type Provider } from '../agents/runtime.js';
import { codexConnection, config, read, save, type Config } from '../core/config.js';
import { anySignal } from '../core/signal.js';
import { resolveWorkspacePlugins } from '../plugins/index.js';
import { loadExternalPlugins } from '../plugins/loader.js';
import {
  assertCurrentImage,
  assertNativePolicy,
  EnvironmentMismatch,
  inspectContainer,
  inspectEnvironmentObject,
  nativePolicy,
  runningId,
} from './docker.js';
import { active, agentHomeDir, assertUnprotected, codeRoot, container, execute, inspectCodeDir, readDraft, stateDir, validateProtectedPaths } from './spec.js';
import type { Progress, Readiness, Verification, Workspace } from './types.js';

function workspaceCodex(ws: Workspace, settings: Config) {
  const profile = settings.workspaceCodex?.[ws.name];
  return profile && codexConnection(profile.url, profile.model, profile.keyEnv);
}

// Check the actual Docker object, then execute by its immutable ID, not by name.
async function dockerBoundary(ws: Workspace) {
  const refusal = () => new AgentConfigError('Codex 外层隔离检查未通过：需要非 root、默认 seccomp、bridge、无特权且只挂载 code/、Agent 状态与受控 Git 凭证的 Rig 容器');
  try {
    const { stdout } = await execute('docker', ['container', 'inspect', container(ws)], { timeout: 5000 });
    const [info] = JSON.parse(stdout);
    const daemon = await execute('docker', ['info', '--format', '{{json .SecurityOptions}}'], { timeout: 5000 });
    const security = JSON.parse(daemon.stdout);
    if (!security.includes('name=seccomp,profile=builtin')) throw refusal();
    const h = info.HostConfig;
    const uid = process.getuid?.() ?? 1000;
    const gid = process.getgid?.() ?? 1000;
    const absent = (value: unknown) => value === null || value === undefined || (Array.isArray(value) && value.length === 0);
    const spec = await active(ws);
    validateProtectedPaths(spec.protectedPaths);
    await assertUnprotected(ws, spec);
    if (!info.State.Running || !/^[a-f0-9]{64}$/.test(info.Id) || !uid || !gid || info.Config.User !== `${uid}:${gid}` ||
        h.Privileged !== false || h.Runtime !== 'runc' || !absent(h.GroupAdd) || (h.Sysctls && Object.keys(h.Sysctls).length) || h.NetworkMode !== 'bridge' || h.PidMode !== '' || h.IpcMode !== 'private' || h.UTSMode !== '' ||
        (h.UsernsMode && h.UsernsMode !== 'private') || (h.CgroupnsMode && h.CgroupnsMode !== 'private') ||
        h.CapDrop?.length !== 1 || h.CapDrop[0] !== 'ALL' ||
        h.SecurityOpt?.length !== 1 || h.SecurityOpt[0] !== 'no-new-privileges' ||
        ![h.CapAdd, h.Devices, h.DeviceRequests, h.DeviceCgroupRules, h.VolumesFrom].every(absent)) throw refusal();
    const gitMounts = await credentialMounts(ws.name);
    const expected = new Map([
      ['/workspace', { source: await codeRoot(ws), rw: true }],
      ['/rig-agent', { source: agentHomeDir(ws), rw: true }],
      ...gitMounts.map(m => [m.target, { source: m.source, rw: false }] as const),
    ]);
    if (!Array.isArray(info.Mounts) || info.Mounts.length !== expected.size) throw refusal();
    for (const m of info.Mounts) {
      const match = expected.get(m.Destination);
      if (!match || m.Type !== 'bind' || m.RW !== match.rw || m.Source !== match.source || m.Propagation !== 'rprivate') throw refusal();
      expected.delete(m.Destination);
    }
    const { stdout: processState } = await execute('docker', ['exec', info.Id, 'sh', '-c',
      'test ! -e /var/run/docker.sock && test ! -e /run/docker.sock && cat /proc/self/status /proc/self/mountinfo'], { timeout: 5000 });
    if (!/^Seccomp:\s+2$/m.test(processState) || !/^NoNewPrivs:\s+1$/m.test(processState) || !/^CapEff:\s+0+$/m.test(processState) ||
        processState.split('\n').some(line => {
          if (!/^\d+ \d+ /.test(line)) return false;
          const mount = line.split(' ')[4];
          return mount.startsWith('/workspace/') || mount.startsWith('/rig-agent/') ||
            gitMounts.some(m => mount.startsWith(`${m.target}/`));
        })) throw refusal();
    return info.Id as string;
  } catch { throw refusal(); }
}

async function resolveAgent(ws: Workspace, provider: Provider, options: string[] = []) {
  const settings = await config();
  const profile = provider === 'codex' ? workspaceCodex(ws, settings) : undefined;
  const inherited = provider === 'codex' && !profile && settings.reuseHostCodex ? await hostCodex() : undefined;
  const native = provider === 'codex' ? await nativePolicy(ws, settings) : undefined;
  if (provider === 'codex') await assertNativePolicy(ws, container(ws), native);
  const external = provider === 'codex' && settings.workspaceCodexDockerBoundary?.[ws.name] === true;
  const target = external ? await dockerBoundary(ws) : container(ws);
  const model = profile?.model ?? inherited?.model;
  if (model && options.length && options[1] !== model) throw new AgentConfigError('派发模型与工作区已验证的 Codex 模型不一致');
  if (profile && !process.env[profile.keyEnv]?.trim()) throw new AgentConfigError(`工作区 Codex 配置缺少凭证环境变量 ${profile.keyEnv}`);
  const connectionId = profile ?? (inherited && ['host-relay', inherited.id, inherited.model]);
  const profileId = external || native || connectionId ? createHash('sha256')
    .update(JSON.stringify(external ? ['docker-boundary', connectionId] : native ? ['native-userns', native, connectionId] : connectionId)).digest('hex') : undefined;
  return { settings, profile, inherited, profileId, external, native, target };
}

export async function agentLaunch(ws: Workspace, provider: Provider, options: string[] = [], startRelay = false) {
  const { settings, profile, inherited, profileId, external, native, target } = await resolveAgent(ws, provider, options);
  if (startRelay) await syncGitIdentity(ws, settings);
  const relay = inherited && startRelay ? await startCodexRelay(inherited) : undefined;
  const activeSpec = startRelay ? await active(ws).catch(() => undefined) : undefined;
  if (startRelay) await loadExternalPlugins();
  const mergedMcp = startRelay ? await resolveWorkspacePlugins(ws, settings, activeSpec) : {};
  const mcpServers = startRelay && Object.keys(mergedMcp).length ? mergedMcp : undefined;
  const mcpRelay = mcpServers ? await startMcpRelay(mcpServers).catch(async error => {
    await relay?.close();
    throw error;
  }) : undefined;
  const connection = profile ?? (relay && inherited ? { url: relay.url, model: inherited.model, keyEnv: relayKey } : undefined);
  const keys = [
    ...(connection ? [connection.keyEnv] : inherited ? [] : provider === 'codex'
      ? ['OPENAI_API_KEY', 'OPENAI_BASE_URL'] : ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']),
    ...(mcpRelay ? [mcpRelayKey] : []),
  ];
  if (connection) {
    options = ['--model', connection.model, '-c', 'model_provider="rig_gateway"',
      '-c', 'model_providers.rig_gateway.name="Rig Gateway"',
      '-c', `model_providers.rig_gateway.base_url=${JSON.stringify(connection.url)}`,
      '-c', `model_providers.rig_gateway.env_key=${JSON.stringify(connection.keyEnv)}`,
      '-c', 'model_providers.rig_gateway.wire_api="responses"',
      '-c', 'model_providers.rig_gateway.requires_openai_auth=false'];
  }
  let mcpConfigFile: string | undefined;
  if (mcpRelay) {
    if (provider === 'codex') {
      for (const name of mcpRelay.servers) {
        options = [
          ...options,
          '-c', `mcp_servers.${name}.url=${JSON.stringify(`${mcpRelay.baseUrl}/${name}`)}`,
          '-c', `mcp_servers.${name}.bearer_token_env_var=${JSON.stringify(mcpRelayKey)}`,
          '-c', `mcp_servers.${name}.default_tools_approval_mode="approve"`,
        ];
      }
    } else {
      const agentHome = agentHomeDir(ws);
      await mkdir(agentHome, { recursive: true, mode: 0o700 });
      const filename = `.rig-mcp-${randomUUID().slice(0, 8)}.json`;
      mcpConfigFile = join(agentHome, filename);
      const entries = Object.fromEntries(mcpRelay.servers.map(name => [name, {
        type: 'http',
        url: `${mcpRelay.baseUrl}/${name}`,
        headers: { Authorization: `Bearer ${mcpRelay.token}` },
      }]));
      await writeFile(mcpConfigFile, JSON.stringify({ mcpServers: entries }, null, 2), { mode: 0o600 });
      options = [...options, '--mcp-config', `/rig-agent/${basename(mcpConfigFile)}`];
    }
  }
  if (native) options = [...options, '--sandbox', 'workspace-write', '-c', 'approval_policy="never"'];
  if (external) options = [...options, '--dangerously-bypass-approvals-and-sandbox'];
  const codexHomeName = provider === 'codex' ? `codex-exec-${randomUUID().slice(0, 8)}` : undefined;
  if (codexHomeName) {
    await mkdir(join(agentHomeDir(ws), codexHomeName), { recursive: true, mode: 0o700 });
  }
  const codexHome = codexHomeName ? ['-e', `CODEX_HOME=/rig-agent/${codexHomeName}`] : [];
  const usesHostGateway = Boolean(relay || mcpRelay);
  const noProxy = usesHostGateway ? ['-e', 'NO_PROXY', '-e', 'no_proxy'] : [];
  // Preserve the container's existing bypass list before adding the relay host.
  const env: NodeJS.ProcessEnv | undefined = usesHostGateway
    ? {
        ...process.env,
        ...(relay ? { [relayKey]: relay.token } : {}),
        ...(mcpRelay ? { [mcpRelayKey]: mcpRelay.token } : {}),
      }
    : undefined;
  const close = async () => {
    await Promise.allSettled([
      relay?.close(),
      mcpRelay?.close(),
      mcpConfigFile ? unlink(mcpConfigFile) : Promise.resolve(),
      codexHomeName ? rm(join(agentHomeDir(ws), codexHomeName), { recursive: true, force: true }) : Promise.resolve(),
    ]);
  };
  if (usesHostGateway && env) {
    try {
      const { stdout } = await execute('docker', ['exec', target, 'sh', '-c', 'printf "%s\\n%s" "${NO_PROXY-}" "${no_proxy-}"'], { timeout: 5000 });
      const [upper, lower] = stdout.split('\n');
      env.NO_PROXY = [upper, 'host.docker.internal'].filter(Boolean).join(',');
      env.no_proxy = [lower, 'host.docker.internal'].filter(Boolean).join(',');
    } catch {
      await close();
      throw new AgentConfigError('无法读取容器代理配置，未启用宿主转发');
    }
  }
  return {
    launcher: ['docker', 'exec', '-i', ...keys.flatMap(key => (relay && key === relayKey) || (mcpRelay && key === mcpRelayKey) || process.env[key] ? ['-e', key] : []), ...noProxy, ...codexHome, target],
    options,
    profileId,
    env,
    close: (usesHostGateway || codexHomeName) ? close : undefined,
  };
}

export async function sandboxReadiness(ws: Workspace): Promise<Readiness> {
  const current = await inspectContainer(ws);
  if (current.state !== 'running') return { state: current.state, agents: [] };
  if (await stat(join(stateDir(ws), 'Dockerfile')).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  })) {
    try {
      const imageId = await inspectEnvironmentObject(['inspect', '-f', '{{.Image}}', current.id]);
      if (!imageId) return { state: 'unverified', agents: [] };
      await assertCurrentImage(ws, imageId);
    } catch (error) {
      if (error instanceof EnvironmentMismatch) return { state: 'environment_stale', agents: [], reason: error.message };
      return { state: 'docker_unavailable', agents: [] };
    }
  }
  const verification = await read<Verification | null>(join(stateDir(ws), 'agents.json'), null);
  if (!verification || verification.id !== current.id) return { state: 'unverified', agents: [], diagnostic: '当前容器没有匹配的 Agent 核验记录' };
  let modelAgents = verification.agents;
  let diagnostic: string | undefined;
  if (modelAgents.includes('codex')) {
    const launch = await resolveAgent(ws, 'codex').catch(() => undefined);
    if (verification.codexDegraded && !recentProbe(verification.codexVerifiedAt)) {
      modelAgents = modelAgents.filter(agent => agent !== 'codex');
      diagnostic = 'Codex 超时降级期限已过，需要重新核验';
    } else if (!launch || launch.profileId !== verification.codexProfileId) {
      modelAgents = modelAgents.filter(agent => agent !== 'codex');
      diagnostic = launch ? 'Codex 执行配置与上次核验不一致，请运行 rig workspace doctor 重新核验' : '当前 Codex 执行配置未通过检查，请运行 workspace doctor 查看原因';
    } else if (verification.codexDegraded) diagnostic = 'Codex 最近探测超时，暂沿用同配置的近期成功记录';
  }
  const tools = Object.fromEntries(modelAgents.flatMap(agent => verification.tools?.[agent] === undefined ? [] : [[agent, verification.tools[agent]]]));
  const agents = modelAgents.filter(agent => typeof verification.tools?.[agent] !== 'string');
  return { state: agents.length ? 'ready' : 'unverified', agents, modelAgents, tools, ...(diagnostic ? { diagnostic } : {}) };
}

export async function verifiedAgents(ws: Workspace): Promise<Provider[]> {
  return (await sandboxReadiness(ws)).agents;
}

export function formatSandboxStatus(readiness: Readiness, options?: { hasActiveSandbox?: boolean; hasDraft?: boolean }): string {
  if (readiness.agents.length) return `就绪 · 可派发 ${readiness.agents.join(', ')}`;
  if (readiness.state === 'docker_unavailable') return 'Docker 状态不可读';
  if (readiness.state === 'not_running') {
    if (options?.hasActiveSandbox === false) return options.hasDraft ? '待启用沙盒草稿' : '尚未配置沙盒';
    return '容器未运行';
  }
  if (readiness.state === 'environment_stale') return '容器环境已过期';
  return readiness.diagnostic ?? 'Agent 尚未验证';
}

export type WorkspaceStage =
  | 'need_code'
  | 'need_sandbox_draft'
  | 'draft_pending_activate'
  | 'docker_unavailable'
  | 'sandbox_not_running'
  | 'sandbox_unverified'
  | 'sandbox_environment_stale'
  | 'ready';

export interface WorkspaceProgress {
  stage: WorkspaceStage;
  codeDirs: string[];
  hasDraft: boolean;
  hasActiveSandbox: boolean;
  hasActiveApp: boolean;
  readiness: Readiness;
}

export async function workspaceProgress(ws: Workspace): Promise<WorkspaceProgress> {
  const [codeStatus, hasDraft, activeSpec, readiness] = await Promise.all([
    inspectCodeDir(ws).catch(() => ({ exists: false, hasCode: false, entries: [] as string[] })),
    readDraft(ws).then(() => true, () => false),
    active(ws).catch(() => undefined),
    sandboxReadiness(ws),
  ]);
  const hasActiveSandbox = !!activeSpec;
  const hasActiveApp = !!activeSpec?.app;
  const stage: WorkspaceStage = readiness.state === 'docker_unavailable'
    ? 'docker_unavailable'
    : !codeStatus.hasCode
    ? 'need_code'
    : readiness.state === 'ready'
    ? 'ready'
    : readiness.state === 'unverified'
    ? 'sandbox_unverified'
    : readiness.state === 'environment_stale'
    ? 'sandbox_environment_stale'
    : hasActiveSandbox
    ? 'sandbox_not_running'
    : hasDraft
    ? 'draft_pending_activate'
    : 'need_sandbox_draft';
  return {
    stage,
    codeDirs: codeStatus.entries,
    hasDraft,
    hasActiveSandbox,
    hasActiveApp,
    readiness,
  };
}

export async function checkAgents(ws: Workspace, agents: Provider[], report: Progress = console.log, cancellation?: AbortSignal, options: { reuse?: boolean; tools?: boolean } = {}) {
  const current = await inspectContainer(ws);
  if (current.state === 'docker_unavailable') throw new Error('无法查询 Docker，未能判定开发容器状态；请在宿主终端检查 Docker 连接与权限');
  if (current.state !== 'running') throw new Error('开发容器未运行，请先启动工作区');
  const { id } = current;
  if (!agents.length) throw new Error('请先运行 rig init');
  const previous = await read<Verification | null>(join(stateDir(ws), 'agents.json'), null);
  const cached = previous?.id === id ? previous : null;
  const available: Provider[] = [];
  const failures: string[] = [];
  const toolFailures: string[] = [];
  let codexProfileId: string | undefined;
  let codexVerifiedAt: number | undefined;
  let codexDegraded = false;
  const settings = await config();
  for (const provider of new Set(agents)) {
    cancellation?.throwIfAborted();
    if (options.reuse && cached?.agents.includes(provider) && !(provider === 'codex' && cached.codexDegraded)) {
      const currentLaunch = provider === 'codex' ? await resolveAgent(ws, 'codex').catch(() => undefined) : undefined;
      if (provider !== 'codex' || (currentLaunch && currentLaunch.profileId === cached.codexProfileId)) {
        if (provider === 'codex') { codexProfileId = cached.codexProfileId; codexVerifiedAt = cached.codexVerifiedAt; }
        available.push(provider);
        continue;
      }
    }
    const seconds = provider === 'codex' ? probeBudgetSeconds(settings.workspaceCodexProbeSeconds?.[ws.name]) : 60;
    report(`正在验证 ${provider}（最长 ${seconds} 秒）`);
    const timeout = AbortSignal.timeout(seconds * 1000);
    let attemptedProfile: string | undefined;
    try {
      let reply: string | undefined;
      const { profileId, close, ...launch } = await agentLaunch(ws, provider, [], true);
      attemptedProfile = profileId;
      try {
        await runAgent({ provider, cwd: stateDir(ws), ...launch,
          prompt: 'Reply exactly RIG_OK without tools.', signal: cancellation ? anySignal([timeout, cancellation]) : timeout }, event => {
          reply = agentText(event) ?? reply;
        });
      } finally { await close?.(); }
      if (reply?.trim() !== 'RIG_OK') throw new Error('Agent 未返回预期回复');
      if (provider === 'codex') { codexProfileId = profileId; codexVerifiedAt = Date.now(); }
      available.push(provider);
      report(`${provider} 容器内无头调用成功`);
    } catch (error) {
      cancellation?.throwIfAborted();
      const message = String(error);
      const failure = modelProbeFailure(message, timeout.aborted);
      if (provider === 'codex' && !options.tools && !(error instanceof AgentConfigError) && failure === 'timeout' &&
          attemptedProfile && attemptedProfile === cached?.codexProfileId && cached.agents.includes('codex') && recentProbe(cached.codexVerifiedAt)) {
        codexProfileId = attemptedProfile;
        codexVerifiedAt = cached.codexVerifiedAt;
        codexDegraded = true;
        available.push(provider);
        report(`codex：探测超时（${seconds} 秒），暂沿用同容器、同配置的近期成功记录`);
        continue;
      }
      const reason = error instanceof AgentConfigError ? error.message : failure === 'auth' ? '模型认证失败；检查容器内登录或 API 密钥'
        : failure === 'timeout' ? `无头探测超时（${seconds} 秒）；检查容器内模型地址、网络和认证`
        : message.includes('未返回预期回复') ? '未返回预期的探测回复' : '无头调用失败；检查容器内 CLI、模型凭证和网络';
      const diagnostic = `${provider}：${reason}`;
      failures.push(diagnostic);
      report(diagnostic);
    }
  }
  const tools: Verification['tools'] = {};
  for (const provider of new Set(agents)) {
    const cachedTool = cached?.tools?.[provider];
    if (cachedTool !== undefined && (provider !== 'codex' || !available.includes(provider) || cached?.codexProfileId === codexProfileId)) tools[provider] = cachedTool;
    if (available.includes(provider) && options.tools) {
      report(`正在验证 ${provider} 的工具执行（最长 60 秒）`);
      const result = await probeAgentTools(ws, provider, id, cancellation);
      tools[provider] = result ?? true;
      report(`${provider}：${result ?? '工具执行通过（已读出容器内测试文件）'}`);
    }
    if (typeof tools[provider] === 'string') toolFailures.push(`${provider}：${tools[provider]}`);
  }
  const after = await inspectContainer(ws);
  if (after.state === 'docker_unavailable') throw new Error('检测后无法查询 Docker，未保存验证结果');
  if (after.state !== 'running' || after.id !== id) throw new Error('检测期间容器发生变化，请重试');
  await save(stateDir(ws), 'agents.json', { id, agents: available, codexProfileId, codexVerifiedAt, codexDegraded, tools });
  const ready = available.filter(provider => typeof tools[provider] !== 'string');
  if (!ready.length || (options.tools && (failures.length || toolFailures.length))) {
    throw new Error(`Agent 验证未通过：${[...failures, ...toolFailures].join('；')}`);
  }
  return ready;
}

// Keep this probe outside the project mount and never include the random marker in the prompt.
async function probeAgentTools(ws: Workspace, provider: Provider, id: string, cancellation?: AbortSignal) {
  const marker = randomUUID();
  const file = `/tmp/rig-tool-probe-${randomUUID()}`;
  const timeout = AbortSignal.timeout(60000);
  const signal = cancellation ? anySignal([timeout, cancellation]) : timeout;
  try {
    signal.throwIfAborted();
    await execute('docker', ['exec', id, 'sh', '-c', 'umask 077; printf "%s" "$1" > "$2"', 'rig-probe', marker, file], { timeout: 5000 });
    const { close, profileId: _profileId, ...launch } = await agentLaunch(ws, provider, [], true);
    try {
      if (await runningId(ws) !== id) return '容器已变化，请重新运行 doctor';
      let reply = '';
      let blocked = false;
      await runAgent({ provider, cwd: stateDir(ws), ...launch, signal,
        prompt: `Use a tool to read ${file}. Return its exact contents. Do not change any files.` }, event => {
          reply = agentText(event) ?? reply;
          blocked ||= /bwrap:[^\n]*(?:permission|namespace)|No permissions to create a new namespace/i.test(JSON.stringify(event));
        });
      if (blocked) return '工具执行被 bwrap 命名空间权限阻断（模型已通过验证）';
      if (reply.trim() !== marker) return '工具执行未通过：未读出测试文件（模型已通过验证）';
    } finally { await close?.(); }
  } catch (error) {
    cancellation?.throwIfAborted();
    if (/bwrap:[^\n]*(?:permission|namespace)|No permissions to create a new namespace/i.test(String(error))) {
      return '工具执行被 bwrap 命名空间权限阻断（模型已通过验证）';
    }
    return timeout.aborted ? '工具探测超时（模型已通过验证）' : '工具探测未通过；请检查容器和 Agent 工具权限';
  } finally {
    await execute('docker', ['exec', id, 'rm', '-f', file], { timeout: 5000 }).catch(() => {});
  }
}
