import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { effectivePreviewPort, type Config, type McpServerConfig } from '../core/config.js';
import { previewUrls, stateDir } from '../sandbox/spec.js';
import type { Sandbox, Workspace } from '../sandbox/types.js';

export type WorkspaceEnvKey = 'workspaceName' | 'workspaceRoot' | 'codeRoot' | 'previewUrl' | 'previewUrls' | 'screenshotsDir';

export interface BuiltinPlugin {
  id: string;
  description: string;
  mcpServer: McpServerConfig;
  workspaceEnv?: Record<string, WorkspaceEnvKey>;
  detect?: (ws: Workspace, spec?: Sandbox) => Promise<boolean>;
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

export const BUILTIN_PLUGINS: Record<string, BuiltinPlugin> = {
  'device-bridge': {
    id: 'device-bridge',
    description: '外部 Android AVD (adb) 与鸿蒙模拟器 (hdc) 端口转发、安装、日志、截图与 UI 交互桥接',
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
    detect: async ws => await hasMobileProject(ws),
  },
  'browser-preview': {
    id: 'browser-preview',
    description: '宿主机无头浏览器预览与 UI 验收（抓 Console/Network 错误、DOM 文本与截图）',
    mcpServer: {
      command: process.execPath,
      args: [fileURLToPath(new URL('./browser-preview/server.js', import.meta.url))],
    },
    workspaceEnv: {
      RIG_PREVIEW_URL: 'previewUrl',
      RIG_APP_PREVIEW_URLS: 'previewUrls',
      RIG_SCREENSHOT_DIR: 'screenshotsDir',
    },
    detect: async (_ws, spec) => Boolean(spec?.app && (spec.app.port !== undefined || spec.app.ports?.length)),
  },
};

export function resolvePluginServer(
  plugin: BuiltinPlugin,
  context: { ws: Workspace; previewUrl: string; previewUrls?: string },
): McpServerConfig {
  const server = plugin.mcpServer;
  if (!('command' in server) || !plugin.workspaceEnv) return server;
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
  return { ...server, env: { ...server.env, ...injected } };
}

export async function resolveWorkspacePlugins(
  ws: Workspace,
  settings: Config,
  spec?: Sandbox,
): Promise<Record<string, McpServerConfig>> {
  const previewPort = effectivePreviewPort(settings, ws.name);
  const previewUrl = `http://127.0.0.1:${previewPort}`;
  const previewUrlsValue = spec?.app ? previewUrls(spec.app, previewPort).join(',') : previewUrl;
  const disabled = new Set(settings.workspaceDisabledPlugins?.[ws.name] ?? []);
  const explicitWs = settings.workspaceMcpServers?.[ws.name] ?? {};
  const autoResolved: Record<string, McpServerConfig> = {};

  for (const plugin of Object.values(BUILTIN_PLUGINS)) {
    if (disabled.has(plugin.id) || explicitWs[plugin.id] || settings.mcpServers?.[plugin.id]) continue;
    if (await plugin.detect?.(ws, spec)) {
      autoResolved[plugin.id] = resolvePluginServer(plugin, { ws, previewUrl, previewUrls: previewUrlsValue });
    }
  }
  const merged = { ...autoResolved, ...settings.mcpServers, ...explicitWs };
  for (const id of disabled) delete merged[id];
  return merged;
}
