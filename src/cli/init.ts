import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostCodex } from '../agents/codex-relay.js';
import { type Provider } from '../agents/runtime.js';
import { listChannels } from '../channels/index.js';
import { getChannelConfig, home, save, workspace, type Config } from '../core/config.js';
import { prompt } from '../core/prompt.js';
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

async function detectProviders(args: string[]): Promise<Provider[]> {
  const index = args.indexOf('--agents');
  if (index >= 0) return parseAgents(args[index + 1] ?? '');
  return [...supportedAgents];
}

async function chooseMainProvider(verified: Provider[], current?: Provider): Promise<Provider> {
  if (current && verified.includes(current)) return current;
  if (verified.length === 1 || !process.stdin.isTTY || !process.stdout.isTTY) return verified[0];
  while (true) {
    const labels = verified.map((name, idx) => `[${idx + 1}] ${name}`).join(' ');
    const answer = (await prompt(`选择主 Agent ${labels}（回车默认 1）: `)).trim();
    if (!answer) return verified[0];
    const index = Number(answer);
    if (Number.isInteger(index) && index >= 1 && index <= verified.length) return verified[index - 1];
    const byName = verified.find(name => name === answer.toLowerCase());
    if (byName) return byName;
    console.error(`请输入 1-${verified.length} 或 Agent 名称`);
  }
}

export async function handleInitOrDoctor(command: 'init' | 'doctor', args: string[], settings: Config) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const providers = command === 'init' ? await detectProviders(args) : supportedAgents;
  if (command === 'init') console.log(`正在探测 ${providers.join(', ')}`);
  const results = await Promise.all(providers.map(async provider => {
    try {
      const { stdout } = await execute(provider, ['--version'], { timeout: 5000 });
      console.log(`${provider}: ${stdout.trim()}`);
      return provider;
    } catch {
      if (command === 'doctor' || args.includes('--agents')) {
        console.error(`${provider}: ${command === 'init' ? '无头调用或版本检查失败' : '版本检查失败'}`);
      }
    }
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
    settings.main = await chooseMainProvider(verified, settings.main);
    console.log(`主 Agent：${settings.main}（可用 rig main <agent> 切换）`);
    if (settings.reuseHostCodex === undefined && verified.includes('codex') && await hostCodex().then(() => true, () => false)) {
      settings.reuseHostCodex = true;
      console.log('已默认启用宿主 Codex 模型连接复用（可用 rig codex reuse-host off 关闭）');
    }
    await save(home, 'config.json', settings);
    await setupOptional(settings, args.includes('--skip-channel'));
    return;
  }
  console.log(`本地对话：${settings.main && settings.mainVerified?.includes(settings.main) && available.includes(settings.main) && settings.current ? `可用（${settings.main}）` : '请运行 rig init 并登记工作区'}`);
  for (const channel of listChannels()) {
    const configured = channel.isConfigured(getChannelConfig(settings, channel.id));
    console.log(`${channel.label}：${configured ? '已配置，运行 rig start 检查连接' : `未配置，运行 rig channel setup ${channel.id}`}`);
  }
  if (settings.current) {
    const ws = workspace(settings);
    const agents = await verifiedAgents(ws);
    console.log(`开发派发：${agents.length ? agents.join(', ') : '运行 rig workspace start 或 doctor'}`);
    const spec = await active(ws).catch(() => undefined);
    const ready = spec?.app && await app(ws, 'health').then(() => true, () => false);
    console.log(`应用联调：${ready ? '就绪' : spec?.app ? '未就绪，运行 rig workspace status' : '未配置'}`);
    console.log(`Git：${settings.workspaceGit?.[ws.name] || settings.git ? '使用 Rig 提交身份' : '默认继承宿主 Git 全局配置'}`);
  }
}
