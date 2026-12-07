import { chooseChannel, getChannelPlugin, listChannels, resolveConfiguredChannel } from '../channels/index.js';
import { effectivePreviewPort, getChannelConfig, home, mcpServerName, parsePreviewPort, removeChannelConfig, save, setChannelConfig, workspace, type Config, type McpServerConfig } from '../core/config.js';
import { prompt } from '../core/prompt.js';
import { modelAlias, modelOptions, resolveDefaultModel, resolveRoles, roleId, validateModelName } from '../core/roles.js';
import { getPlugin, listPlugins, resolvePluginServer } from '../plugins/index.js';
import { getPluginSource, installExternalPlugin, listInstalledChannelPlugins, loadExternalPlugins, uninstallExternalPlugin } from '../plugins/loader.js';
import { active } from '../sandbox/index.js';
import { gitIdentity } from './init-setup.js';

export async function handleModel(action: string | undefined, args: string[], settings: Config): Promise<boolean> {
  if (action === 'list' && args.length === 2) {
    for (const provider of ['codex', 'claude'] as const) {
      const rawDefault = settings.defaultModels?.[provider];
      const resolvedDefault = resolveDefaultModel(settings, provider);
      const defaultNote = resolvedDefault
        ? `${resolvedDefault}${rawDefault && rawDefault !== resolvedDefault ? ` (别名 ${rawDefault})` : ''}`
        : '未设置（跟随 CLI 默认）';
      console.log(`default  ${provider}  ${defaultNote}`);
    }
    for (const provider of ['codex', 'claude'] as const) {
      for (const [alias, model] of Object.entries(settings.models?.[provider] ?? {})) {
        console.log(`${provider}  ${alias}  ${model}`);
      }
    }
    return true;
  }
  if (action === 'add') {
    const [provider, alias, model, ...extra] = args.slice(2);
    if ((provider !== 'codex' && provider !== 'claude') || !modelAlias.test(alias ?? '') || !model || extra.length) {
      throw new Error('用法 rig model add <codex|claude> <alias> <model>');
    }
    const valid = validateModelName(model);
    settings.models = { ...settings.models, [provider]: { ...settings.models?.[provider], [alias]: valid } };
    await save(home, 'config.json', settings);
    console.log(`已登记模型 ${provider}/${alias} -> ${valid}`);
    return true;
  }
  if (action === 'remove') {
    const [provider, alias, ...extra] = args.slice(2);
    if ((provider !== 'codex' && provider !== 'claude') || !modelAlias.test(alias ?? '') || extra.length) {
      throw new Error('用法 rig model remove <codex|claude> <alias>');
    }
    const current = settings.models?.[provider];
    if (!current || !Object.hasOwn(current, alias)) throw new Error(`未登记模型 ${provider}/${alias}`);
    const referencing = Object.entries(settings.roleModels ?? {})
      .filter(([, binding]) => binding.provider === provider && binding.alias === alias)
      .map(([role]) => role);
    if (referencing.length) {
      throw new Error(`角色 ${referencing.join(', ')} 正在绑定 ${provider}/${alias}，请先执行 rig role unbind <role>`);
    }
    const nextProvider = { ...current };
    delete nextProvider[alias];
    const nextModels = { ...settings.models };
    if (Object.keys(nextProvider).length) nextModels[provider] = nextProvider;
    else delete nextModels[provider];
    settings.models = Object.keys(nextModels).length ? nextModels : undefined;
    if (settings.defaultModels?.[provider] === alias) {
      const nextDefaults = { ...settings.defaultModels };
      delete nextDefaults[provider];
      settings.defaultModels = Object.keys(nextDefaults).length ? nextDefaults : undefined;
    }
    await save(home, 'config.json', settings);
    console.log(`已移除模型 ${provider}/${alias}`);
    return true;
  }
  if (action === 'default') {
    const [provider, target, ...extra] = args.slice(2);
    if ((provider !== 'codex' && provider !== 'claude') || !target || extra.length) {
      throw new Error('用法 rig model default <codex|claude> <model|alias|clear>');
    }
    if (target === 'clear') {
      if (settings.defaultModels) {
        const nextDefaults = { ...settings.defaultModels };
        delete nextDefaults[provider];
        settings.defaultModels = Object.keys(nextDefaults).length ? nextDefaults : undefined;
        await save(home, 'config.json', settings);
      }
      console.log(`已清除 ${provider} 默认模型，将跟随 CLI 自身默认配置`);
      return true;
    }
    const hasAlias = Object.hasOwn(settings.models?.[provider] ?? {}, target);
    const stored = hasAlias ? target : validateModelName(target);
    settings.defaultModels = { ...settings.defaultModels, [provider]: stored };
    await save(home, 'config.json', settings);
    const resolved = resolveDefaultModel(settings, provider);
    console.log(`已设置 ${provider} 默认模型：${resolved}${resolved !== stored ? `（别名 ${stored}）` : ''}`);
    if (provider === 'codex' && settings.reuseHostCodex) {
      console.log('提示：当前已开启 reuseHostCodex，容器内子 Agent 仍受宿主机 ~/.codex/config.toml 授权网关模型约束；主会话与未开启复用场景将使用此默认模型。');
    }
    return true;
  }
  return false;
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
  if (action === 'unbind') {
    const [role, ...extra] = args.slice(2);
    if (!roleId.test(role ?? '') || extra.length) {
      throw new Error('用法 rig role unbind <role>');
    }
    if (settings.roleModels && Object.hasOwn(settings.roleModels, role)) {
      const next = { ...settings.roleModels };
      delete next[role];
      settings.roleModels = Object.keys(next).length ? next : undefined;
      await save(home, 'config.json', settings);
    }
    console.log(`已解除角色 ${role} 的模型绑定，将回退到默认模型`);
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

export async function handleChannel(action: string | undefined, args: string[], settings: Config): Promise<boolean> {
  if (action === 'list') {
    if (args.length !== 2) throw new Error('用法：rig channel list');
    const selected = resolveConfiguredChannel(settings)?.id;
    for (const plugin of listChannels()) {
      const configured = plugin.isConfigured(getChannelConfig(settings, plugin.id));
      console.log(`${plugin.id}  ${plugin.label}  [${configured ? '已配置' : '未配置'}${selected === plugin.id ? '，当前' : ''}]${plugin.description ? `  ${plugin.description}` : ''}`);
    }
    return true;
  }
  if (action === 'setup' && args.length === 2) {
    await chooseChannel(settings);
    return true;
  }
  if (action !== 'setup' && action !== 'bind' && action !== 'use' && action !== 'remove' && action !== 'doctor') return false;

  const id = args[2];
  if (action === 'doctor') {
    if (args.length > 3) throw new Error('用法：rig channel doctor [id]');
    const plugin = id ? getChannelPlugin(id) : undefined;
    if (id && !plugin) throw new Error(`未知渠道：${id}，运行 rig channel list 查看可用渠道`);
    for (const channel of plugin ? [plugin] : listChannels()) {
      const current = getChannelConfig(settings, channel.id);
      try {
        const configured = channel.isConfigured(current);
        const result = channel.doctor
          ? await channel.doctor(current)
          : { ok: configured, message: configured ? '已配置' : `未配置，运行 rig channel setup ${channel.id}` };
        console.log(`${channel.label}：${result.ok ? '正常' : '异常'}，${result.message}`);
      } catch {
        console.log(`${channel.label}：异常，诊断失败`);
      }
    }
    return true;
  }

  if (!id || ((action === 'use' || action === 'remove') && args.length !== 3)) {
    throw new Error(`用法：rig channel ${action} <id>${action === 'setup' || action === 'bind' ? ' [args...]' : ''}`);
  }
  const plugin = getChannelPlugin(id);
  if (!plugin) throw new Error(`未知渠道：${id}，运行 rig channel list 查看可用渠道`);
  const current = getChannelConfig(settings, id);
  if (action === 'setup') {
    if (!plugin.setup) throw new Error(`${plugin.label} 不支持交互配置`);
    const value = await plugin.setup({ prompt }, args.slice(3), current);
    if (value === undefined) {
      console.log('已取消配置。');
      return true;
    }
    setChannelConfig(settings, id, value);
  } else if (action === 'bind') {
    if (!plugin.bind) throw new Error(`${plugin.label} 不支持命令行绑定`);
    setChannelConfig(settings, id, await plugin.bind(args.slice(3), current));
  } else if (action === 'use') {
    if (!current || !plugin.isConfigured(current)) throw new Error(`${plugin.label} 尚未配置，请运行 rig channel setup ${id}`);
    setChannelConfig(settings, id, current);
  } else {
    removeChannelConfig(settings, id);
  }
  await save(home, 'config.json', settings);
  return true;
}

export async function handleWeCom(action: string | undefined, args: string[], settings: Config, _name?: string, _path?: string): Promise<boolean> {
  if (!action) return false;
  return handleChannel(action, ['channel', action, 'wecom', ...args.slice(2)], settings);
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
  if (action === 'install') {
    if (args.length !== 3) throw new Error('用法：rig plugin install <pkg|dir>');
    const result = await installExternalPlugin(args[2]);
    console.log(`已安装 ${result.kind} 插件 ${result.id}：${result.location}`);
    return true;
  }
  if (action === 'uninstall') {
    if (args.length !== 3) throw new Error('用法：rig plugin uninstall <id>');
    const id = args[2];
    await uninstallExternalPlugin(id);
    delete settings.mcpServers?.[id];
    for (const [name, servers] of Object.entries(settings.workspaceMcpServers ?? {})) {
      delete servers[id];
      if (!Object.keys(servers).length) delete settings.workspaceMcpServers![name];
    }
    for (const [name, ids] of Object.entries(settings.workspaceDisabledPlugins ?? {})) {
      const remaining = ids.filter(value => value !== id);
      if (remaining.length) settings.workspaceDisabledPlugins![name] = remaining;
      else delete settings.workspaceDisabledPlugins![name];
    }
    removeChannelConfig(settings, id);
    await save(home, 'config.json', settings);
    console.log(`已卸载插件 ${id}`);
    return true;
  }
  if (action === 'doctor') {
    if (args.length > 3) throw new Error('用法：rig plugin doctor [id]');
    const id = args[2];
    const loaded = await loadExternalPlugins();
    const plugin = id ? getPlugin(id) : undefined;
    if (id && !plugin) throw new Error(`未知或加载失败的 MCP 插件：${id}`);
    let failed = loaded.errors.length > 0;
    for (const entry of plugin ? [plugin] : listPlugins()) {
      try {
        const result = entry.doctor
          ? await entry.doctor({ settings })
          : { ok: true, message: '插件已注册，未声明额外诊断' };
        console.log(`${entry.id}：${result.ok ? '正常' : '异常'}，${result.message}`);
        if (!result.ok) failed = true;
      } catch (error) {
        console.log(`${entry.id}：异常，${error instanceof Error ? error.message : String(error)}`);
        failed = true;
      }
    }
    if (failed) throw new Error('插件诊断失败，请检查以上原因');
    return true;
  }
  if (action === 'list') {
    if (args.length !== 2) throw new Error('用法：rig plugin list');
    const ws = settings.current && settings.workspaces[settings.current] ? workspace(settings) : undefined;
    const wsPlugins = ws ? settings.workspaceMcpServers?.[ws.name] ?? {} : {};
    const disabled = new Set(ws ? settings.workspaceDisabledPlugins?.[ws.name] ?? [] : []);
    const spec = ws ? await active(ws).catch(() => undefined) : undefined;
    for (const plugin of listPlugins()) {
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
      console.log(`${plugin.id}  [${scope}]  [${getPluginSource(plugin.id) === 'builtin' ? 'builtin' : 'external'}]  ${plugin.description}`);
    }
    for (const channel of listInstalledChannelPlugins()) {
      console.log(`${channel.id}  [channel]  [external]  ${channel.description}`);
    }
    return true;
  }
  if (action === 'enable' || action === 'disable') {
    const id = args[2];
    const wsName = args[3];
    const plugin = id ? getPlugin(id) : undefined;
    if (!plugin || args.length > 4) {
      throw new Error(`用法：rig plugin ${action} <${listPlugins().map(entry => entry.id).join('|')}> [workspace]`);
    }
    const ws = workspace(settings, wsName);
    const current = { ...(settings.workspaceMcpServers?.[ws.name] ?? {}) };
    const disabledSet = new Set(settings.workspaceDisabledPlugins?.[ws.name] ?? []);
    if (action === 'enable') {
      disabledSet.delete(plugin.id);
      const previewUrl = `http://127.0.0.1:${effectivePreviewPort(settings, ws.name)}`;
      current[plugin.id] = await resolvePluginServer(plugin, { ws, previewUrl, settings });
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
