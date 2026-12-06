import type { Config, McpServerConfig } from '../core/config.js';
import type { Sandbox, Workspace } from '../sandbox/types.js';

export const PLUGIN_API_VERSION = 1;

export interface PluginContext {
  ws: Workspace;
  previewUrl: string;
  previewUrls?: string;
  spec?: Sandbox;
  settings?: Config;
}

export interface PluginCheckResult {
  ok: boolean;
  message: string;
}

export type WorkspaceEnvKey = 'workspaceName' | 'workspaceRoot' | 'codeRoot' | 'previewUrl' | 'previewUrls' | 'screenshotsDir';

export interface RigMcpPlugin {
  apiVersion?: number;
  id: string;
  description: string;
  mcpServer?: McpServerConfig;
  workspaceEnv?: Record<string, WorkspaceEnvKey>;
  scope?: 'container' | 'host' | 'both';
  requiredHostEnv?: string[];
  detect?(ws: Workspace, spec?: Sandbox): Promise<boolean>;
  resolve?(ctx: PluginContext): McpServerConfig | Promise<McpServerConfig>;
  doctor?(ctx?: Partial<PluginContext>): Promise<PluginCheckResult>;
}
