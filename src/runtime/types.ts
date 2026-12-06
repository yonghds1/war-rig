import type { Workspace } from '../sandbox/index.js';

export type Send = (chat: string, text: string, options?: { images?: string[] }) => Promise<void>;

export type Execution = {
  id: string;
  acceptedAt: string;
  ws: Workspace;
  chat: string;
  refresh?: Promise<void>;
  refreshStatus?: string;
  controller: AbortController;
  status: string;
  result: string;
  startedAt?: number;
  currentStep?: string;
  recentSteps?: string[];
  followUp?: string;
  timer?: NodeJS.Timeout;
};

export type Tool = {
  description: string;
  fields: string[];
  optional?: string[];
  call: (args: Record<string, string>) => unknown;
};
