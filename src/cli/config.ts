import { setupWeCom } from '../channels/wecom/setup.js';
import { effectivePreviewPort, home, mcpServerName, parsePreviewPort, save, workspace, type Config, type McpServerConfig } from '../core/config.js';
import { modelAlias, modelOptions, resolveRoles, roleId } from '../core/roles.js';
import { BUILTIN_PLUGINS, resolvePluginServer } from '../plugins/index.js';
import { active } from '../sandbox/index.js';
import { gitIdentity } from './init-setup.js';

export async function handleModel(action: string | undefined, args: string[], settings: Config): Promise<boolean> {
  if (action !== 'add') return false;
  const [provider, alias, model, ...extra] = args.slice(2);
  if ((provider !== 'codex' && provider !== 'claude') || !modelAlias.test(alias ?? '') ||
      !model || /[\s\x00-\x1f]/.test(model) || model.startsWith('-') || extra.length) {
    throw new Error('用法 rig model add <codex|claude> <alias> <model>');
  }
  settings.models = { ...settings.models, [provider]: { ...settings.models?.[provider], [alias]: model } };
  await save(home, 'config.json', settings);
  return true;
}

export async function handleRole(action: string | undefined, args: string[], settings: Config, name?: string): Promise<boolean> {
  if (action === 'list') {
    const ws = workspace(settings, name);
    for (const [id, role] of await resolveRoles(ws.root)) {
      const model = settings.roleModels?.[id];
      console.log(`${id}  ${role.name}${model ? `  ${model.provider}/${model.alias}` : ''}`);
    }
    return true;
  }
  if (action === 'bind') {
    const [role, provider, alias, ...extra] = args.slice(2);
    if (!roleId.test(role ?? '') || (provider !== 'codex' && provider !== 'claude') || !alias || extra.length) {
      throw new Error('用法 rig role bind <role> <codex|claude> <alias>');
    }
    if (role === 'main' && !settings.mainVerified?.includes(provider)) throw new Error('主 Agent CLI 须先通过 rig init 验证');
    if (!(await resolveRoles(workspace(settings).root)).has(role)) throw new Error('角色未定义');
    modelOptions(settings, provider, alias);
    settings.roleModels = { ...settings.roleModels, [role]: { provider, alias } };
    await save(home, 'config.json', settings);
    return true;
  }
  return false;
}

export async function handleGit(action: string | undefined, args: string[], settings: Config): Promise<boolean> {
  if (action !== 'identity') return false;
  const [gitName, email, scope, ...extra] = args.slice(2);
  if (gitName === 'clear' && args.length <= 4) {
    if (email) {
      const ws = workspace(settings, email);
      const workspaceGit = { ...settings.workspaceGit };
      delete workspaceGit[ws.name];
      settings.workspaceGit = workspaceGit;
      console.log(`已清除 ${ws.name} 的工作区 Git 提交身份`);
    } else {
      delete settings.git;
      console.log('已清除全局 Git 提交身份，将沿用仓库和容器配置');
    }
    await save(home, 'config.json', settings);
    return true;
  }
  if (!gitName || !email || extra.length) throw new Error('用法 rig git identity <name> <email> [workspace] 或 rig git identity clear [workspace]');
  const identity = gitIdentity(gitName, email);
  if (scope) {
    const ws = workspace(settings, scope);
    settings.workspaceGit = { ...settings.workspaceGit, [ws.name]: identity };
  } else {
    settings.git = identity;
  }
  await save(home, 'config.json', settings);
  return true;
}

export async function handleConfig(action: string | undefined, name: string | undefined, settings: Config): Promise<boolean> {
  if (action === 'main') {
    if ((name !== 'codex' && name !== 'claude') || !settings.mainVerified?.includes(name)) {
      throw new Error('请选择 rig init 已验证的 Agent');
    }
    settings.main = name;
    if (settings.roleModels) delete settings.roleModels.main;
    await save(home, 'config.json', settings);
    return true;
  }
  if (action === 'progress' && name) {
    const minutes = Number(name);
    if (!Number.isFinite(minutes) || minutes < 0.1 || minutes > 60) throw new Error('汇报间隔须为 0.1 至 60 分钟');
    settings.progressMinutes = minutes;
    await save(home, 'config.json', settings);
    return true;
  }
  if (action === 'preview' && name) {
    if (name === 'clear') {
      delete settings.previewPort;
    } else {
      settings.previewPort = parsePreviewPort(name);
    }
    await save(home, 'config.json', settings);
    return true;
  }
  return false;
}

export async function handleWeCom(action: string | undefined, args: string[], settings: Config, name?: string, path?: string): Promise<boolean> {
  if (action === 'setup') {
    if (!await setupWeCom(settings, args.includes('--manual'))) console.log('已取消绑定。');
    return true;
  }
  if (action === 'bind' && name && path) {
    settings.wecom = { botId: name, user: path };
    await save(home, 'config.json', settings);
    return true;
  }
  return false;
}

export async function handleMcp(action: string | undefined, args: string[], settings: Config): Promise<boolean> {
  if (action === 'list') {
    for (const [name, server] of Object.entries(settings.mcpServers ?? {})) {
      const target = 'url' in server ? server.url : [server.command, ...(server.args ?? [])].join(' ');
      console.log(`${name}  ${'url' in server ? 'http' : 'stdio'}  ${target}`);
    }
    return true;
  }
  if (action === 'remove') {
    const name = args[2];
    if (!name || args.length !== 3) throw new Error('用法：rig mcp remove <name>');
    const servers = { ...settings.mcpServers };
    delete servers[name];
    settings.mcpServers = servers;
    await save(home, 'config.json', settings);
    return true;
  }
  if (action === 'add') {
    const name = args[2];
    const rest = args.slice(3);
    if (!name || !mcpServerName.test(name) || !rest.length) {
      throw new Error('用法：rig mcp add <name> <https-url> 或 rig mcp add <name> -- <command> [args...]');
    }
    let entry: McpServerConfig;
    if (rest[0] === '--') {
      const [command, ...cmdArgs] = rest.slice(1);
      if (!command) throw new Error('请指定 stdio MCP 启动命令');
      entry = { command, ...(cmdArgs.length ? { args: cmdArgs } : {}) };
    } else if (rest.length === 1) {
      const url = new URL(rest[0]);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('HTTP MCP 地址必须为 http(s)://');
      entry = { url: url.href };
    } else {
      throw new Error('用法：rig mcp add <name> <https-url> 或 rig mcp add <name> -- <command> [args...]');
    }
    settings.mcpServers = { ...settings.mcpServers, [name]: entry };
    await save(home, 'config.json', settings);
    return true;
  }
  return false;
}

export async function handlePlugin(action: string | undefined, args: string[], settings: Config): Promise<boolean> {
  if (action === 'list') {
    const ws = settings.current && settings.workspaces[settings.current] ? workspace(settings) : undefined;
    const wsPlugins = ws ? settings.workspaceMcpServers?.[ws.name] ?? {} : {};
    const disabled = new Set(ws ? settings.workspaceDisabledPlugins?.[ws.name] ?? [] : []);
    const spec = ws ? await active(ws).catch(() => undefined) : undefined;
    for (const plugin of Object.values(BUILTIN_PLUGINS)) {
      const matched = ws && !disabled.has(plugin.id) ? await plugin.detect?.(ws, spec) : false;
      const scope = settings.mcpServers?.[plugin.id]
        ? 'global'
        : wsPlugins[plugin.id]
        ? `enabled:${ws!.name}`
        : disabled.has(plugin.id)
        ? `disabled:${ws!.name}`
        : matched
        ? `auto:${ws!.name}`
        : 'idle';
      console.log(`${plugin.id}  [${scope}]  ${plugin.description}`);
    }
    return true;
  }
  if (action === 'enable' || action === 'disable') {
    const id = args[2];
    const wsName = args[3];
    const plugin = id ? BUILTIN_PLUGINS[id] : undefined;
    if (!plugin || args.length > 4) {
      throw new Error(`用法：rig plugin ${action} <${Object.keys(BUILTIN_PLUGINS).join('|')}> [workspace]`);
    }
    const ws = workspace(settings, wsName);
    const current = { ...(settings.workspaceMcpServers?.[ws.name] ?? {}) };
    const disabledSet = new Set(settings.workspaceDisabledPlugins?.[ws.name] ?? []);
    if (action === 'enable') {
      disabledSet.delete(plugin.id);
      const previewUrl = `http://127.0.0.1:${effectivePreviewPort(settings, ws.name)}`;
      current[plugin.id] = resolvePluginServer(plugin, { ws, previewUrl });
    } else {
      delete current[plugin.id];
      disabledSet.add(plugin.id);
    }
    const nextMap = { ...settings.workspaceMcpServers };
    if (Object.keys(current).length) nextMap[ws.name] = current;
    else delete nextMap[ws.name];
    settings.workspaceMcpServers = nextMap;

    const nextDisabled = { ...settings.workspaceDisabledPlugins };
    if (disabledSet.size) nextDisabled[ws.name] = [...disabledSet];
    else delete nextDisabled[ws.name];
    settings.workspaceDisabledPlugins = nextDisabled;

    await save(home, 'config.json', settings);
    console.log(`${action === 'enable' ? '已为工作区启用' : '已为工作区禁用'}插件 ${plugin.id}（${ws.name}）`);
    return true;
  }
  return false;
}

export async function handleCodex(action: string | undefined, name: string | undefined, args: string[], settings: Config): Promise<boolean> {
  if (action === 'reuse-host' && (name === 'on' || name === 'off') && args.length === 3) {
    settings.reuseHostCodex = name === 'on';
    await save(home, 'config.json', settings);
    console.log(settings.reuseHostCodex
      ? '已允许沙盒通过宿主 Rig 复用当前 Codex 模型连接；工作区手动配置优先'
      : '已关闭宿主 Codex 模型连接复用');
    return true;
  }
  return false;
}
