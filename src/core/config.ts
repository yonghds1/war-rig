import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Provider } from '../agents/runtime.js';

export const home = resolve(process.env.RIG_HOME ?? join(homedir(), '.war-rig'));
export type GitIdentity = { name: string; email: string };

export type CodexConnection = { url: string; model: string; keyEnv: string };

export type McpServerConfig =
  | { command: string; args?: string[]; env?: Record<string, string>; allowedHostEnv?: string[] }
  | { url: string; headers?: Record<string, string> };

export const mcpServerName = /^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/;

export function codexConnection(url: string, model: string, keyEnv: string): CodexConnection {
  let endpoint: URL;
  try { endpoint = new URL(url); }
  catch { throw new Error('Codex 网关必须是有效的 HTTP(S) URL'); }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Codex 网关必须使用 HTTP(S)，且不能包含凭证、查询参数或片段');
  }
  if (!model.trim() || /[\x00-\x1f\x7f]/.test(model)) throw new Error('请指定有效的 Codex 模型');
  if (!/^RIG_CODEX_[A-Z0-9_]+$/.test(keyEnv)) throw new Error('凭证变量名必须以 RIG_CODEX_ 开头，例如 RIG_CODEX_API_KEY');
  return { url: endpoint.href, model, keyEnv };
}

export interface Config {
  sourceAccess?: import('../runtime/source-access.js').SourceAccessPolicy;
  reuseHostCodex?: boolean;
  workspaceCodexNativeUserns?: Record<string, boolean>;
  workspaceCodexDockerBoundary?: Record<string, boolean>;
  workspaceCodex?: Record<string, CodexConnection>;
  git?: GitIdentity;
  projectGit?: Record<string, Record<string, GitIdentity>>;
  workspaceGit?: Record<string, GitIdentity>;
  agents: Provider[];
  main?: Provider;
  models?: Partial<Record<Provider, Record<string, string>>>;
  lanes?: Partial<Record<'main' | 'child', { provider: Provider; model: string | null } | null>>;
  defaultModels?: Partial<Record<Provider, string>>;
  roleModels?: Record<string, { provider: Provider; alias: string }>;
  mainVerified?: Provider[];
  current?: string;
  progressMinutes?: number;
  taskTimeoutMinutes?: number;
  workspaceCodexProbeSeconds?: Record<string, number>;
  previewPort?: number;
  workspacePreviewPort?: Record<string, number>;
  mcpServers?: Record<string, McpServerConfig>;
  workspaceMcpServers?: Record<string, Record<string, McpServerConfig>>;
  workspaceDisabledPlugins?: Record<string, string[]>;
  workspaces: Record<string, string>;
  activeChannel?: string;
  channels?: Record<string, Record<string, unknown>>;
  wecom?: { botId: string; user: string; chat?: string; secret?: string };
}

export function getChannelConfig<T extends Record<string, unknown> = Record<string, unknown>>(settings: Config, id: string): T | undefined {
  if (settings.channels && Object.hasOwn(settings.channels, id)) return settings.channels[id] as T;
  return id === 'wecom' ? settings.wecom as T | undefined : undefined;
}

export function setChannelConfig(settings: Config, id: string, value: Record<string, unknown>, activate = true) {
  settings.channels = { ...settings.channels, [id]: value };
  if (activate) settings.activeChannel = id;
  if (id === 'wecom') delete settings.wecom;
}

export function removeChannelConfig(settings: Config, id: string) {
  if (settings.channels) delete settings.channels[id];
  if (id === 'wecom') delete settings.wecom;
  if (settings.activeChannel === id) delete settings.activeChannel;
}
export async function read<T>(path: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(path, 'utf8')) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw error;
  }
}
export async function save(dir: string, name: string, value: unknown) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, randomUUID());
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, join(dir, name));
}
export const DEFAULT_PREVIEW_PORT = 8080;

export function parsePreviewPort(value: string): number {
  if (!/^\d+$/.test(value.trim())) throw new Error('预览端口必须为 1-65535 的整数');
  const port = Number(value.trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('预览端口必须为 1-65535 的整数');
  return port;
}
export function effectivePreviewPort(settings: Config, wsName = settings.current): number {
  if (wsName && settings.workspacePreviewPort && Object.hasOwn(settings.workspacePreviewPort, wsName)) {
    return settings.workspacePreviewPort[wsName];
  }
  return settings.previewPort ?? DEFAULT_PREVIEW_PORT;
}
export const config = () => read<Config>(join(home, 'config.json'), { agents: [], workspaces: {} });
let modelLaneWrite: Promise<unknown> = Promise.resolve();
export function updateModelLane(
  lane: 'main' | 'child',
  binding: { provider: Provider; model: string | null } | null | undefined,
  fallback: Config,
) {
  const write = modelLaneWrite.catch(() => {}).then(async () => {
    const settings = await read<Config>(join(home, 'config.json'), fallback);
    const lanes = { ...settings.lanes };
    if (binding === undefined) delete lanes[lane];
    else lanes[lane] = binding;
    if (Object.keys(lanes).length) settings.lanes = lanes;
    else delete settings.lanes;
    await save(home, 'config.json', settings);
    return settings;
  });
  modelLaneWrite = write;
  return write;
}
export function workspace(settings: Config, name = settings.current) {
  if (!name || !Object.hasOwn(settings.workspaces, name)) throw new Error('请选择已登记的工作区');
  return { name, root: settings.workspaces[name] };
}
