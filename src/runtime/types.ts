import type { Workspace } from '../sandbox/index.js';

export type Send = (chat: string, text: string, options?: { channelId?: string; images?: string[]; suppressDisplay?: boolean }) => Promise<void>;

export type ReplyContext = { id: string; workspace: string; chat: string; channelId?: string };
export type ReplyDisplayEvent = ReplyContext & {
  type: 'delta' | 'complete' | 'abort';
  text: string;
  revision: number;
  delta?: string;
};
// 返回 true 表示展示端已接收事件，不表示远端渠道投递成功。
export type ReplyObserver = (event: ReplyDisplayEvent) => boolean | void;

export type Execution = {
  id: string;
  acceptedAt: string;
  attempt?: number;
  runId?: string;
  processStarted?: boolean;
  processContainer?: string;
  persistence?: Promise<void>;
  ws: Workspace;
  chat: string;
  channelId?: string;
  localSession?: string;
  refresh?: Promise<void>;
  refreshStatus?: string;
  controller: AbortController;
  status: string;
  result: string;
  timeoutMinutes?: number; deadlineAt?: number; providerSessionId?: string;
  requestedModel?: string; reportedModel?: string;
  startedAt?: number;
  summary?: string;
  role?: string;
  agent?: string;
  lastEventAt?: number;
  currentStep?: string;
  recentSteps?: string[];
  followUp?: string;
  pendingInput?: string;
  inputs?: { id: string; text: string; state: 'queued' | 'delivering' | 'processed' | 'unprocessed' | 'withdrawn' }[];
  stopRequested?: boolean;
  pauseRequested?: boolean;
  outputCircuitBreak?: boolean;
  forkSessionId?: string;
  parentTaskId?: string;
  timer?: NodeJS.Timeout;
};

export type Tool = {
  description: string;
  fields: string[];
  optional?: string[];
  call: (args: Record<string, string>) => unknown;
};
