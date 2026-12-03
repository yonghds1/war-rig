import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostCodex } from '../agents/codex-relay.js';
import { type Provider } from '../agents/runtime.js';
import { prompt } from '../channels/wecom/setup.js';
import { home, save, workspace, type Config } from '../core/config.js';
import { Runtime } from '../runtime/index.js';
import { active, app, execute, verifiedAgents } from '../sandbox/index.js';
import { setupOptional } from './init-setup.js';

const supportedAgents = ['codex', 'claude'] as const;

function parseAgents(input: string): Provider[] {
  const names = input.trim().toLowerCase().split(/[,，\s]+/);
  return [...new Set(names.map(name => {
    if (name === '1' || name === 'codex') return 'codex';
    if (name === '2' || name === 'claude') return 'claude';
    throw new Error('请选择至少一个 Agent，输入 1、2 或 1,2');
  }))] as Provider[];
}

async function selectAgents(args: string[]): Promise<Provider[]> {
  const index = args.indexOf('--agents');
  if (index >= 0) return parseAgents(args[index + 1] ?? '');
  if (!process.stdin.isTTY || !process.stdout.isTTY) return ['codex'];
  while (true) {
    const answer = await prompt('探测 Agent（至少选一个，可多选）[1] Codex [2] Claude Code（回车默认 1，同时探测输入 1,2）: ');
    try { return parseAgents(answer || '1'); }
    catch (error) { console.error((error as Error).message); }
  }
}

export async function handleInitOrDoctor(command: 'init' | 'doctor', args: string[], settings: Config) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const providers = command === 'init' ? await selectAgents(args) : supportedAgents;
  if (command === 'init') console.log(`正在探测 ${providers.join(', ')}`);
  const results = await Promise.all(providers.map(async provider => {
    try {
      const { stdout } = await execute(provider, ['--version'], { timeout: 5000 });
      console.log(`${provider}: ${stdout.trim()}`);
      return provider;
    } catch { console.error(`${provider}: ${command === 'init' ? '无头调用或版本检查失败' : '版本检查失败'}`); }
  }));
  const available = results.filter((provider): provider is Provider => provider !== undefined);
  if (!available.length) throw new Error('未找到可用 Agent');
  if (command === 'init') {
    settings.agents = available;
    const checks = await Promise.all(available.map(async provider => {
      const runtime = new Runtime({ ...settings, main: provider }, async () => {});
      try {
        const probeRoot = await mkdtemp(join(tmpdir(), 'rig-init-'));
        try { await runtime.probe({ name: 'probe', root: probeRoot }); }
        finally { await rm(probeRoot, { recursive: true }); }
        console.log(`${provider} MCP 验证通过`);
        return provider;
      } catch { console.error(`${provider} MCP 验证失败`); }
      finally { await runtime.close(); }
    }));
    const verified = checks.filter((provider): provider is Provider => provider !== undefined);
    if (!verified.length) throw new Error('没有 Agent 通过 MCP 验证，请检查 CLI 配置后重试');
    settings.mainVerified = verified;
    settings.main = settings.main && verified.includes(settings.main) ? settings.main : verified[0];
    if (settings.reuseHostCodex === undefined && verified.includes('codex') && await hostCodex().then(() => true, () => false)) {
      settings.reuseHostCodex = true;
      console.log('已默认启用宿主 Codex 模型连接复用（可用 rig codex reuse-host off 关闭）');
    }
    await save(home, 'config.json', settings);
    await setupOptional(settings, args.includes('--skip-channel'));
    return;
  }
  console.log(`本地对话：${settings.main && settings.mainVerified?.includes(settings.main) && available.includes(settings.main) && settings.current ? `可用（${settings.main}）` : '请运行 rig init 并登记工作区'}`);
  console.log(`企业微信：${settings.wecom && (settings.wecom.secret || process.env.RIG_WECOM_SECRET) ? '已配置，运行 rig start 检查连接' : '未绑定，运行 rig wecom setup'}`);
  if (settings.current) {
    const ws = workspace(settings);
    const agents = await verifiedAgents(ws);
    console.log(`开发派发：${agents.length ? agents.join(', ') : '运行 rig workspace start 或 doctor'}`);
    const spec = await active(ws).catch(() => undefined);
    const ready = spec?.app && await app(ws, 'health').then(() => true, () => false);
    console.log(`应用联调：${ready ? '就绪' : spec?.app ? '未就绪，运行 rig workspace status' : '未配置'}`);
    console.log(`Git：${settings.workspaceGit?.[ws.name] || settings.git ? '使用 Rig 提交身份' : '沿用仓库和容器配置'}`);
  }
}
