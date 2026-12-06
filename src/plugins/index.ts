import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { effectivePreviewPort, mcpServerName, type Config, type McpServerConfig } from '../core/config.js';
import { previewUrls, stateDir } from '../sandbox/spec.js';
import type { Sandbox, Workspace } from '../sandbox/types.js';
import {
  PLUGIN_API_VERSION,
  type PluginCheckResult,
  type PluginContext,
  type RigMcpPlugin,
  type WorkspaceEnvKey,
} from '../sdk/plugin.js';
import { resolveBrowserBin } from './browser-preview/browser.js';
import { resolveAdbBin, resolveHdcBin } from './device-bridge/drivers.js';

export type { PluginCheckResult, PluginContext, RigMcpPlugin, WorkspaceEnvKey };
export type BuiltinPlugin = RigMcpPlugin;
export { PLUGIN_API_VERSION };

const execFileAsync = promisify(execFile);

function errorDetail(error: unknown): string {
  if (error && typeof error === 'object') {
    const err = error as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : err.stderr?.toString('utf8').trim();
    if (stderr) return stderr;
    const stdout = typeof err.stdout === 'string' ? err.stdout.trim() : err.stdout?.toString('utf8').trim();
    if (stdout) return stdout;
    if (err.message) return err.message;
  }
  return String(error);
}

async function probeBinary(label: string, bin: string, args: string[]): Promise<{ ok: boolean; detail: string }> {
  try {
    await execFileAsync(bin, args, { timeout: 3000 });
    return { ok: true, detail: `${label}: ${bin}` };
  } catch (error) {
    return { ok: false, detail: `${label} (${bin}): ${errorDetail(error)}` };
  }
}

async function hasMobileProject(ws: Workspace): Promise<boolean> {
  const codeDir = join(ws.root, 'code');
  const markers = new Set(['android', 'harmony', 'ohos']);
  try {
    const entries = await readdir(codeDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (markers.has(entry.name)) return true;
      const subDir = join(codeDir, entry.name);
      for (const marker of markers) {
        if (await stat(join(subDir, marker)).then(s => s.isDirectory(), () => false)) {
          return true;
        }
      }
    }
  } catch { /* ignore */ }
  return false;
}

export const BUILTIN_PLUGINS: Record<string, RigMcpPlugin> = {
  'device-bridge': {
    apiVersion: PLUGIN_API_VERSION,
    id: 'device-bridge',
    description: '外部 Android AVD (adb) 与鸿蒙模拟器 (hdc) 端口转发、安装、日志、截图与 UI 交互桥接',
    scope: 'host',
    mcpServer: {
      command: process.execPath,
      args: [fileURLToPath(new URL('./device-bridge/server.js', import.meta.url))],
    },
    workspaceEnv: {
      RIG_WORKSPACE_ROOT: 'workspaceRoot',
      RIG_WORKSPACE_CODE_ROOT: 'codeRoot',
      RIG_APP_PREVIEW_URLS: 'previewUrls',
      RIG_SCREENSHOT_DIR: 'screenshotsDir',
    },
    requiredHostEnv: [
      'RIG_ADB_BIN',
      'RIG_HDC_BIN',
      'ANDROID_HOME',
      'ANDROID_SDK_ROOT',
      'ANDROID_WINDOWS_CONFIG',
      'DEVECO_SDK_HOME',
    ],
    detect: async ws => await hasMobileProject(ws),
    doctor: async () => {
      const [adbBin, hdcBin] = await Promise.all([resolveAdbBin(), resolveHdcBin()]);
      const [adbRes, hdcRes] = await Promise.all([
        probeBinary('adb', adbBin, ['version']),
        probeBinary('hdc', hdcBin, ['-v']),
      ]);
      return {
        ok: adbRes.ok || hdcRes.ok,
        message: `${adbRes.detail}；${hdcRes.detail}`,
      };
    },
  },
  'browser-preview': {
    apiVersion: PLUGIN_API_VERSION,
    id: 'browser-preview',
    description: '宿主机无头浏览器预览与 UI 验收（抓 Console/Network 错误、DOM 文本与截图）',
    scope: 'host',
    mcpServer: {
      command: process.execPath,
      args: [fileURLToPath(new URL('./browser-preview/server.js', import.meta.url))],
    },
    workspaceEnv: {
      RIG_PREVIEW_URL: 'previewUrl',
      RIG_APP_PREVIEW_URLS: 'previewUrls',
      RIG_SCREENSHOT_DIR: 'screenshotsDir',
    },
    requiredHostEnv: [
      'RIG_BROWSER_BIN',
      'RIG_PREVIEW_URL',
      'DISPLAY',
      'WAYLAND_DISPLAY',
      'XDG_RUNTIME_DIR',
      'XAUTHORITY',
    ],
    detect: async (_ws, spec) => Boolean(spec?.app && (spec.app.port !== undefined || spec.app.ports?.length)),
    doctor: async () => {
      try {
        const bin = await resolveBrowserBin();
        const res = await probeBinary('browser', bin, ['--version']);
        return { ok: res.ok, message: res.detail };
      } catch (error) {
        return { ok: false, message: errorDetail(error) };
      }
    },
  },
};

interface RegisteredPluginEntry {
  plugin: RigMcpPlugin;
  source: string;
}

const registry = new Map<string, RegisteredPluginEntry>();
for (const plugin of Object.values(BUILTIN_PLUGINS)) {
  registry.set(plugin.id, { plugin, source: 'builtin' });
}

export function listPlugins(): RigMcpPlugin[] {
  return [...registry.values()].map(entry => entry.plugin);
}

export function getPlugin(id: string): RigMcpPlugin | undefined {
  return registry.get(id)?.plugin;
}

export function getRegisteredPluginSource(id: string): string | undefined {
  return registry.get(id)?.source;
}

export function registerPlugin(plugin: RigMcpPlugin, source: string): void {
  if (plugin.apiVersion !== undefined && plugin.apiVersion !== PLUGIN_API_VERSION) {
    throw new Error(`插件 ${plugin.id} 的 API 版本不兼容：${plugin.apiVersion}`);
  }
  if (!mcpServerName.test(plugin.id)) {
    throw new Error(`插件 ID 格式无效：${plugin.id}`);
  }
  if (registry.has(plugin.id)) {
    throw new Error(`插件已注册：${plugin.id}`);
  }
  registry.set(plugin.id, { plugin, source });
}

export function unregisterPlugin(id: string): void {
  if (Object.hasOwn(BUILTIN_PLUGINS, id)) {
    throw new Error(`不能移除内置插件：${id}`);
  }
  registry.delete(id);
}

function mergeAllowedHostEnv(
  existing: readonly string[] | undefined,
  required: readonly string[] | undefined,
): string[] | undefined {
  const merged = [...new Set([...(existing ?? []), ...(required ?? [])])];
  return merged.length ? merged : undefined;
}

function enrichServer(
  server: McpServerConfig,
  plugin: Pick<RigMcpPlugin, 'workspaceEnv' | 'requiredHostEnv'>,
  context?: PluginContext,
  injectWorkspaceEnv = false,
): McpServerConfig {
  if (!('command' in server)) return server;

  let nextEnv = server.env ? { ...server.env } : undefined;
  if (injectWorkspaceEnv && plugin.workspaceEnv && context) {
    const values: Record<WorkspaceEnvKey, string> = {
      workspaceName: context.ws.name,
      workspaceRoot: context.ws.root,
      codeRoot: join(context.ws.root, 'code'),
      previewUrl: context.previewUrl,
      previewUrls: context.previewUrls ?? context.previewUrl,
      screenshotsDir: join(stateDir(context.ws), 'agent-home', 'screenshots'),
    };
    const injected: Record<string, string> = {};
    for (const [envName, key] of Object.entries(plugin.workspaceEnv)) {
      injected[envName] = values[key];
    }
    nextEnv = { ...nextEnv, ...injected };
  }

  const allowedHostEnv = mergeAllowedHostEnv(server.allowedHostEnv, plugin.requiredHostEnv);
  if (!nextEnv && !allowedHostEnv) return server;

  return {
    ...server,
    ...(nextEnv ? { env: nextEnv } : {}),
    ...(allowedHostEnv ? { allowedHostEnv } : {}),
  };
}

export async function resolvePluginServer(
  plugin: RigMcpPlugin,
  context: PluginContext,
): Promise<McpServerConfig> {
  const base = plugin.resolve ? await plugin.resolve(context) : plugin.mcpServer;
  if (!base) {
    throw new Error(`插件 ${plugin.id} 未提供 MCP 服务配置`);
  }
  return enrichServer(base, plugin, context, true);
}

export async function resolveWorkspacePlugins(
  ws: Workspace,
  settings: Config,
  spec?: Sandbox,
): Promise<Record<string, McpServerConfig>> {
  const previewPort = effectivePreviewPort(settings, ws.name);
  const previewUrl = `http://127.0.0.1:${previewPort}`;
  const previewUrlsValue = spec?.app ? previewUrls(spec.app, previewPort).join(',') : previewUrl;
  const context: PluginContext = { ws, previewUrl, previewUrls: previewUrlsValue, spec, settings };
  const disabled = new Set(settings.workspaceDisabledPlugins?.[ws.name] ?? []);
  const explicitWs = settings.workspaceMcpServers?.[ws.name] ?? {};
  const autoResolved: Record<string, McpServerConfig> = {};

  for (const plugin of listPlugins()) {
    if (disabled.has(plugin.id) || explicitWs[plugin.id] || settings.mcpServers?.[plugin.id]) continue;
    if (await plugin.detect?.(ws, spec)) {
      autoResolved[plugin.id] = await resolvePluginServer(plugin, context);
    }
  }

  const merged: Record<string, McpServerConfig> = { ...autoResolved, ...settings.mcpServers, ...explicitWs };
  for (const id of disabled) delete merged[id];

  for (const [id, server] of Object.entries(merged)) {
    const plugin = getPlugin(id);
    if (plugin && !autoResolved[id]) {
      merged[id] = enrichServer(server, plugin, context, false);
    }
  }
  return merged;
}
