import type { Provider } from '../agents/runtime.js';

export type Workspace = { name: string; root: string };

export type AppPort = {
  host?: number;
  container: number;
};

export type AppHostInfra = {
  project?: string;
  cwd: string;
  start: string[];
  stop: string[];
  health?: string[];
};

export type Sandbox = {
  version: 1;
  dockerfile: string;
  protectedPaths?: string[];
  app?: {
    cwd: string;
    start: string[];
    stop: string[];
    health: string[];
    status?: string[];
    refresh?: Record<string, string[]>;
    port?: number;
    ports?: AppPort[];
    infra?: AppHostInfra;
  };
};

export type Progress = (message: string) => void;
export type PrepareOptions = { phase?: Progress; detail?: Progress; signal?: AbortSignal };

export type ContainerInspection = { state: 'running'; id: string } | { state: 'not_running' | 'docker_unavailable' };

export type Verification = {
  id: string;
  agents: Provider[];
  codexProfileId?: string;
  codexVerifiedAt?: number;
  codexDegraded?: boolean;
  tools?: Partial<Record<Provider, string | true>>;
};

export type Readiness = {
  state: 'ready' | 'unverified' | 'not_running' | 'docker_unavailable' | 'environment_stale';
  agents: Provider[];
  modelAgents?: Provider[];
  tools?: Verification['tools'];
  reason?: string;
  diagnostic?: string;
};
