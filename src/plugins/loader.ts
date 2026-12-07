import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { getChannelPlugin, isBuiltinChannel, registerChannel, unregisterChannel } from '../channels/index.js';
import { home, mcpServerName, type McpServerConfig } from '../core/config.js';
import { confined } from '../sandbox/spec.js';
import { CHANNEL_API_VERSION, type ChannelPlugin } from '../sdk/channel.js';
import { PLUGIN_API_VERSION, type RigMcpPlugin, type WorkspaceEnvKey } from '../sdk/plugin.js';
import { BUILTIN_PLUGINS, getPlugin, getRegisteredPluginSource, registerPlugin, unregisterPlugin } from './index.js';

export interface PluginManifest {
  apiVersion: 1;
  id: string;
  kind: 'mcp' | 'channel';
  description: string;
  entry?: string;
  mcpServer?: McpServerConfig;
  workspaceEnv?: Record<string, WorkspaceEnvKey>;
  requiredHostEnv?: string[];
  scope?: 'container' | 'host' | 'both';
}

interface InstalledPlugin {
  id: string;
  kind: PluginManifest['kind'];
  location: string;
  root: string;
  packageName?: string;
  registered: boolean;
}

export interface PluginLoadError { location: string; id?: string; message: string }
export interface PluginLoadResult { loaded: PluginManifest[]; errors: PluginLoadError[] }

const execute = promisify(execFile);
const installed = new Map<string, InstalledPlugin>();
const loading = new Map<string, Promise<PluginLoadResult>>();
const workspaceKeys = new Set(['workspaceName', 'workspaceRoot', 'codeRoot', 'previewUrl', 'previewUrls', 'screenshotsDir']);
const rootDir = (pluginsDir?: string) => resolve(pluginsDir ?? join(home, 'plugins'));
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string' && !item.includes('\0'));
const stringMap = (value: unknown) => object(value) && Object.values(value).every(item => typeof item === 'string' && !item.includes('\0'));

function validateMcpServer(server: unknown): asserts server is McpServerConfig {
  if (!object(server)) throw new Error('mcpServer 必须为合法 MCP 配置');
  if ('command' in server && !('url' in server)) {
    if (typeof server.command !== 'string' || !server.command.trim() || server.command.startsWith('-') || /[\x00-\x1f\x7f]/.test(server.command)) {
      throw new Error('mcpServer.command 必须为有效命令且不能以 - 开头');
    }
    if (server.args !== undefined && !strings(server.args)) throw new Error('mcpServer.args 必须为字符串数组');
    if (server.env !== undefined && !stringMap(server.env)) throw new Error('mcpServer.env 必须为字符串映射');
    if (server.allowedHostEnv !== undefined && !strings(server.allowedHostEnv)) throw new Error('allowedHostEnv 必须为字符串数组');
  } else if ('url' in server && !('command' in server)) {
    if (typeof server.url !== 'string' || !['http:', 'https:'].includes(new URL(server.url).protocol)) throw new Error('mcpServer.url 必须使用 HTTP(S)');
    if (server.headers !== undefined && !stringMap(server.headers)) throw new Error('mcpServer.headers 必须为字符串映射');
  } else throw new Error('mcpServer 必须且只能包含 command 或 url');
}

function validateOptions(value: Record<string, unknown>) {
  if (value.requiredHostEnv !== undefined && !strings(value.requiredHostEnv)) throw new Error('requiredHostEnv 必须为字符串数组');
  if (value.workspaceEnv !== undefined && (!object(value.workspaceEnv) || !Object.values(value.workspaceEnv).every(key => typeof key === 'string' && workspaceKeys.has(key)))) {
    throw new Error('workspaceEnv 包含无效的工作区变量映射');
  }
  if (value.scope !== undefined && !['container', 'host', 'both'].includes(String(value.scope))) throw new Error('插件 scope 无效');
}

async function readManifest(location: string): Promise<PluginManifest> {
  const value: unknown = JSON.parse(await readFile(await confined(location, 'rig-plugin.json'), 'utf8'));
  if (!object(value)) throw new Error('rig-plugin.json 必须为对象');
  if (value.apiVersion !== PLUGIN_API_VERSION) throw new Error(`插件 API 版本不兼容：${value.apiVersion}`);
  if (typeof value.id !== 'string' || !mcpServerName.test(value.id)) throw new Error('插件 id 格式无效');
  if (Object.hasOwn(BUILTIN_PLUGINS, value.id) || isBuiltinChannel(value.id)) throw new Error(`插件 id 与内置插件冲突：${value.id}`);
  if (value.kind !== 'mcp' && value.kind !== 'channel') throw new Error('插件 kind 必须为 mcp 或 channel');
  if (typeof value.description !== 'string' || !value.description.trim()) throw new Error('插件 description 不能为空');
  validateOptions(value);
  if (value.entry !== undefined) {
    if (typeof value.entry !== 'string' || !value.entry || isAbsolute(value.entry) || win32.isAbsolute(value.entry) || value.entry.split(/[\\/]/).includes('..')) {
      throw new Error('插件 entry 必须为插件目录内的相对路径，禁止路径穿越');
    }
    await confined(location, value.entry);
  } else if (value.kind === 'channel') throw new Error('channel 插件必须提供 entry');
  else validateMcpServer(value.mcpServer);
  if (value.mcpServer !== undefined) validateMcpServer(value.mcpServer);
  return value as unknown as PluginManifest;
}

async function loadDirectory(location: string, root: string, packageName?: string, fresh = false): Promise<PluginManifest> {
  const manifest = await readManifest(location);
  const previous = installed.get(manifest.id);
  if (previous) {
    if (previous.location === location) return manifest;
    throw new Error(`插件 id 已注册于其他目录：${manifest.id}`);
  }
  let value: unknown;
  if (manifest.entry) {
    const url = pathToFileURL(await confined(location, manifest.entry));
    if (fresh) url.searchParams.set('rig-load', String(Date.now()) + Math.random());
    const module = await import(url.href);
    value = module.default ?? module.plugin ?? module.channel;
    if (!object(value) || value.id !== manifest.id) throw new Error(`插件入口必须导出与 manifest id 一致的 plugin/channel 对象：${manifest.id}`);
    const expectedVersion = manifest.kind === 'channel' ? CHANNEL_API_VERSION : PLUGIN_API_VERSION;
    if ((manifest.kind === 'channel' || value.apiVersion !== undefined) && value.apiVersion !== expectedVersion) throw new Error(`插件 API 版本不兼容：${value.apiVersion}`);
  } else value = { ...manifest };
  const plugin: Record<string, unknown> = { ...manifest, ...(value as Record<string, unknown>), apiVersion: manifest.kind === 'channel' ? CHANNEL_API_VERSION : PLUGIN_API_VERSION };
  let registered = true;
  if (manifest.kind === 'mcp') {
    validateOptions(plugin);
    if (plugin.resolve !== undefined && typeof plugin.resolve !== 'function') throw new Error('插件 resolve 必须为函数');
    if (!plugin.resolve) validateMcpServer(plugin.mcpServer);
    for (const key of ['detect', 'doctor']) {
      if (plugin[key] !== undefined && typeof plugin[key] !== 'function') throw new Error(`插件 ${key} 必须为函数`);
    }
    registerPlugin(plugin as unknown as RigMcpPlugin, location);
  } else {
    if (typeof plugin.label !== 'string' || !plugin.label.trim()) throw new Error('channel 插件必须提供 label');
    for (const key of ['isConfigured', 'defaultTarget', 'outboxKey', 'connect']) {
      if (typeof plugin[key] !== 'function') throw new Error(`channel 插件必须提供 ${key}()`);
    }
    if (!getChannelPlugin(manifest.id)) registerChannel(plugin as unknown as ChannelPlugin);
    else registered = false;
  }
  installed.set(manifest.id, { id: manifest.id, kind: manifest.kind, location, root, packageName, registered });
  return manifest;
}

async function directories(dir: string) {
  try { return (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isDirectory()); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function getPluginSource(id: string): string | undefined {
  return installed.get(id)?.location ?? getRegisteredPluginSource(id) ?? (isBuiltinChannel(id) ? 'builtin' : undefined);
}

export function listInstalledChannelPlugins(): Array<{ id: string; location: string; description: string }> {
  const channels: Array<{ id: string; location: string; description: string }> = [];
  for (const item of installed.values()) {
    if (item.kind !== 'channel') continue;
    const plugin = getChannelPlugin(item.id);
    channels.push({ id: item.id, location: item.location, description: plugin?.description ?? plugin?.label ?? '' });
  }
  return channels;
}

export async function loadExternalPlugins(pluginsDir?: string): Promise<PluginLoadResult> {
  const root = rootDir(pluginsDir);
  const pending = loading.get(root);
  if (pending) return pending;
  const operation = (async () => {
    const result: PluginLoadResult = { loaded: [], errors: [] };
    const attempt = async (location: string, packageName?: string) => {
      try {
        await confined(root, location.slice(root.length + 1));
        result.loaded.push(await loadDirectory(location, root, packageName));
      } catch (error) {
        const failure = { location, id: [...installed.values()].find(item => item.location === location)?.id, message: errorMessage(error) };
        result.errors.push(failure);
        console.warn(`跳过外部插件 ${location}：${failure.message}`);
      }
    };
    try {
      for (const entry of await directories(join(root, 'local'))) await attempt(join(root, 'local', entry.name));
      const modules = join(root, 'packages', 'node_modules');
      for (const entry of await directories(modules)) {
        if (entry.name.startsWith('.')) continue;
        const candidates = entry.name.startsWith('@')
          ? (await directories(join(modules, entry.name))).map(item => `${entry.name}/${item.name}`)
          : [entry.name];
        for (const name of candidates) {
          const location = join(modules, name);
          try { await lstat(join(location, 'rig-plugin.json')); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            throw error;
          }
          await attempt(location, name);
        }
      }
    } catch (error) {
      result.errors.push({ location: root, message: errorMessage(error) });
      console.warn(`读取外部插件目录失败 ${root}：${errorMessage(error)}`);
    }
    return result;
  })();
  loading.set(root, operation);
  try { return await operation; }
  finally { loading.delete(root); }
}

function validateTarget(target: string) {
  if (typeof target !== 'string' || !target || /[\s\x00-\x1f\x7f]/.test(target) || target.startsWith('-')) {
    throw new Error('插件安装目标不能为空、包含空白或控制字符，且不能以 - 开头');
  }
}

async function ensureSubdir(root: string, name: string) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = join(root, name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (await confined(root, name) !== dir) throw new Error('插件安装目录不能是符号链接');
  return dir;
}

function assertAvailable(manifest: PluginManifest) {
  if (installed.has(manifest.id) || getPlugin(manifest.id) || getChannelPlugin(manifest.id)) throw new Error(`插件已注册：${manifest.id}`);
}

function forget(id: string) {
  const record = installed.get(id);
  if (record?.registered) {
    if (record.kind === 'mcp') unregisterPlugin(id);
    else unregisterChannel(id);
  }
  installed.delete(id);
}

export async function installExternalPlugin(target: string, pluginsDir?: string): Promise<{ id: string; kind: PluginManifest['kind']; location: string }> {
  validateTarget(target);
  const root = rootDir(pluginsDir);
  await loadExternalPlugins(root);
  const local = await stat(target).then(value => value.isDirectory(), error => {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  });
  if (local) {
    const manifest = await readManifest(resolve(target));
    assertAvailable(manifest);
    const parent = await ensureSubdir(root, 'local');
    const location = join(parent, manifest.id);
    if (await lstat(location).then(() => true, () => false)) throw new Error(`插件目录已存在：${location}`);
    const staging = await mkdtemp(join(root, '.install-'));
    let moved = false;
    try {
      await cp(resolve(target), join(staging, 'plugin'), { recursive: true, dereference: false, verbatimSymlinks: true });
      await readManifest(join(staging, 'plugin'));
      await rename(join(staging, 'plugin'), location);
      moved = true;
      await loadDirectory(location, root, undefined, true);
      return { id: manifest.id, kind: manifest.kind, location };
    } catch (error) {
      if (moved) { forget(manifest.id); await rm(location, { recursive: true, force: true }); }
      throw error;
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  const match = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@([a-zA-Z0-9.*+~^_-]+))?$/.exec(target);
  if (!match || match[1].length > 214) throw new Error('插件安装目标必须为本地目录或合法 npm 包名（可带 @version）');
  const packageName = match[1];
  const packages = await ensureSubdir(root, 'packages');
  const backup = await mkdtemp(join(root, '.packages-backup-'));
  const location = join(packages, 'node_modules', packageName);
  let addedId: string | undefined;
  try {
    await cp(packages, join(backup, 'packages'), { recursive: true, verbatimSymlinks: true });
    await execute('npm', ['install', '--prefix', packages, '--no-save', '--no-audit', '--no-fund', target], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
    await confined(packages, join('node_modules', packageName));
    const manifest = await readManifest(location);
    assertAvailable(manifest);
    await loadDirectory(location, root, packageName, true);
    addedId = manifest.id;
    return { id: manifest.id, kind: manifest.kind, location };
  } catch (error) {
    if (addedId) forget(addedId);
    if (await stat(join(backup, 'packages')).then(() => true, () => false)) {
      await rm(packages, { recursive: true, force: true });
      await rename(join(backup, 'packages'), packages);
    }
    throw new Error(`npm 插件安装失败，已回滚：${errorMessage(error)}`);
  } finally { await rm(backup, { recursive: true, force: true }); }
}

export async function uninstallExternalPlugin(id: string, pluginsDir?: string): Promise<void> {
  if (typeof id !== 'string' || !mcpServerName.test(id)) throw new Error('插件 id 格式无效');
  if (Object.hasOwn(BUILTIN_PLUGINS, id) || isBuiltinChannel(id)) throw new Error(`不能卸载内置插件：${id}`);
  const root = rootDir(pluginsDir);
  await loadExternalPlugins(root);
  const record = installed.get(id);
  if (!record || record.root !== root) throw new Error(`未找到已安装的外部插件：${id}`);
  await confined(root, record.location.slice(root.length + 1));
  if (record.packageName) {
    const packages = await ensureSubdir(root, 'packages');
    await execute('npm', ['uninstall', '--prefix', packages, '--no-save', '--no-audit', '--no-fund', record.packageName], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  } else await rm(record.location, { recursive: true, force: true });
  forget(id);
}
