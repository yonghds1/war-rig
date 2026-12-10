import { readAppSnapshot, appSnapshotFields } from '../sandbox/app-status.js';
import { attachTerminal, parseShellArgs } from '../sandbox/terminal.js';
import { gitIdentityStatus } from '../sandbox/git-identity.js';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { codexConnection, effectivePreviewPort, home, parsePreviewPort, save, workspace, type Config } from '../core/config.js';
import { Runtime } from '../runtime/index.js';
import {
  activate,
  activateApplication,
  active,
  app,
  build,
  checkAgents,
  cleanApp,
  container,
  execute,
  prepare,
  previewUrls,
  recreateContainer,
  refresh,
  running,
  sandboxReadiness,
  stateDir,
} from '../sandbox/index.js';
import { addWorkspace } from './init-setup.js';

export async function handleWorkspace(args: string[], settings: Config): Promise<boolean> {
  const [, action, name, path] = args;
  if (action === 'shell') {
    const parsed = parseShellArgs(args.slice(2));
    process.exitCode = await attachTerminal(workspace(settings, parsed.name), parsed.options);
    return true;
  }
  if (action === 'add' && name && path) {
    await addWorkspace(settings, name, path);
    return true;
  }
  if (action === 'refresh') {
    if (!name) throw new Error('请指定要刷新的服务名');
    await refresh(workspace(settings, path), name);
    return true;
  }
  if (action === 'codex') {
    if (name === 'sandbox' && args.length === 5 && ['docker', 'native', 'native-userns'].includes(args[4])) {
      const ws = workspace(settings, path);
      settings.workspaceCodexDockerBoundary = { ...settings.workspaceCodexDockerBoundary, [ws.name]: args[4] === 'docker' };
      if (args[4] === 'native-userns' || Object.hasOwn(settings.workspaceCodexNativeUserns ?? {}, ws.name)) {
        settings.workspaceCodexNativeUserns = { ...settings.workspaceCodexNativeUserns, [ws.name]: args[4] === 'native-userns' };
      }
      await save(home, 'config.json', settings);
      console.log(args[4] === 'native-userns'
        ? '已选择 Codex 原生沙盒。请停止开发容器并执行 rig workspace recreate，然后运行 doctor --tools'
        : args[4] === 'docker'
        ? '仅在符合检查的 Docker 开发容器内以外层隔离替代 Codex 内层沙盒；请重新运行 doctor --tools'
        : '已恢复默认 Codex 内层沙盒；请重新运行 doctor --tools');
      return true;
    }
    if (name === 'set' && args.length === 7) {
      const ws = workspace(settings, path);
      const profile = codexConnection(args[4], args[5], args[6]);
      settings.workspaceCodex = { ...settings.workspaceCodex, [ws.name]: profile };
      await save(home, 'config.json', settings);
      console.log(`已保存 ${ws.name} 的执行 Codex 配置；请提供 ${profile.keyEnv} 并重新运行 doctor`);
      return true;
    }
    if (name === 'clear' && args.length <= 4) {
      const ws = workspace(settings, path);
      const profiles = { ...settings.workspaceCodex };
      delete profiles[ws.name];
      settings.workspaceCodex = profiles;
      await save(home, 'config.json', settings);
      console.log(`已移除 ${ws.name} 的工作区 Codex 配置`);
      return true;
    }
    throw new Error('用法：rig workspace codex set <name> <url> <model> <key-env> 、clear [name] 或 sandbox <name> <docker|native|native-userns>');
  }
  if (action === 'preview') {
    if (!name) throw new Error('用法：rig workspace preview <port|clear> [name]');
    const ws = workspace(settings, path);
    if (name === 'clear') {
      const ports = { ...settings.workspacePreviewPort };
      delete ports[ws.name];
      settings.workspacePreviewPort = ports;
      await save(home, 'config.json', settings);
      console.log(`已清除 ${ws.name} 的本机预览端口覆盖`);
      return true;
    }
    const port = parsePreviewPort(name);
    settings.workspacePreviewPort = { ...settings.workspacePreviewPort, [ws.name]: port };
    await save(home, 'config.json', settings);
    console.log(`已设置 ${ws.name} 的本机预览端口为 ${port}（如容器已创建，请执行 rig workspace recreate 生效）`);
    return true;
  }
  const ws = workspace(settings, action === 'doctor' && name === '--tools' ? path : name);
  switch (action) {
    case 'use': settings.current = ws.name; await save(home, 'config.json', settings); return true;
    case 'init': {
      const runtime = new Runtime(settings, async (_chat, text) => { console.log(text); });
      try { await runtime.planSandbox(ws, 'local', false, true); }
      finally { await runtime.close(); }
      return true;
    }
    case 'activate': await activate(ws); return true;
    case 'app-activate': await activateApplication(ws); return true;
    case 'app-start': {
      await app(ws, 'start');
      await app(ws, 'health');
      const urls = previewUrls((await active(ws)).app, effectivePreviewPort(settings, ws.name));
      if (urls.length) console.log(`本机预览：${urls.join('  ')}`);
      return true;
    }
    case 'app-stop': {
      await app(ws, 'stop');
      console.log('已停止应用与基础设施服务');
      return true;
    }
    case 'app-restart': {
      await app(ws, 'stop').catch(() => {});
      await app(ws, 'start');
      await app(ws, 'health');
      const urls = previewUrls((await active(ws)).app, effectivePreviewPort(settings, ws.name));
      if (urls.length) console.log(`本机预览：${urls.join('  ')}`);
      return true;
    }
    case 'app-clean': {
      await cleanApp(ws);
      console.log('已停止并清理应用及隔离基础设施容器、网络和数据卷');
      return true;
    }
    case 'start': {
      await prepare(ws, { phase: console.log, detail: console.log });
      await checkAgents(ws, settings.agents);
      return true;
    }
    case 'restart': {
      await app(ws, 'stop').catch(() => {});
      if (await running(ws)) await execute('docker', ['stop', container(ws)]);
      await prepare(ws, { phase: console.log, detail: console.log });
      await checkAgents(ws, settings.agents);
      return true;
    }
    case 'doctor':
      await checkAgents(ws, settings.agents, console.log, undefined, { tools: args.slice(2).includes('--tools') });
      console.log(`Git 身份 · ${await gitIdentityStatus(ws, settings)}`);
      return true;
    case 'status': {
      for (const [label, value] of appSnapshotFields(await readAppSnapshot(ws))) console.log(`${label} ${value}`);
      const readiness = await sandboxReadiness(ws);
      console.log(`开发容器 ${readiness.state === 'docker_unavailable' ? '状态未知（无法查询 Docker）' : readiness.state === 'not_running' ? '未运行' : '运行中'}`);
      if (readiness.reason) console.log(readiness.reason);
      for (const [agent, result] of Object.entries(readiness.tools ?? {})) console.log(`${agent} 工具验证：${result === true ? '已通过' : result}`);
      console.log(`可派发 Agent：${readiness.agents.join(', ') || '无'}`);
      const spec = await active(ws).catch(() => undefined);
      if (spec?.app) {
        console.log(`应用 ${await app(ws, 'health').then(() => '就绪', () => '未就绪')}`);
        const urls = previewUrls(spec.app, effectivePreviewPort(settings, ws.name));
        if (urls.length) console.log(`本机预览：${urls.join('  ')}`);
      }
      return true;
    }
    case 'stop': await app(ws, 'stop').catch(() => {}); if (await running(ws)) await execute('docker', ['stop', container(ws)]); return true;
    case 'recreate': await recreateContainer(ws); return true;
    case 'session-reset': {
      for (const file of ['session-local.json', 'session.json']) await unlink(join(stateDir(ws), file)).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
      console.log(`已重置工作区 ${ws.name} 的本地主会话上下文，下次对话将重新开启会话`);
      return true;
    }
    case 'rebuild':
      if (await running(ws)) throw new Error('请先停止工作区');
      await active(ws);
      await build(ws, console.log);
      if (await execute('docker', ['inspect', container(ws)]).then(() => true, () => false)) {
        await execute('docker', ['rm', container(ws)]);
      }
      return true;
    default: return false;
  }
}
