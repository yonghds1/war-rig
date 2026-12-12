import { createChannelListener, type ChannelListener, type ChannelListenerDeps } from './channel-listener.js';
import { createChannelWiring } from './wiring.js';
import type { HostEventBus } from './events.js';
import type { ChannelPlugin } from '../channels/index.js';
import type { Config } from '../core/config.js';
import { Runtime } from '../runtime/index.js';
import { runStartup } from './startup.js';
import type { Workspace } from '../sandbox/index.js';

export type HostSetup = {
  listener: ChannelListener | undefined;
  runtime: Runtime;
  startup: () => Promise<void>;
};

export type HostDeps = {
  plugin: ChannelPlugin | undefined;
  settings: Config;
  ws: Workspace;
  bus: HostEventBus;
  localChat: string;
  localSession?: string;
  explicitResume?: boolean;
  channelLabel: string;
  record: (text: string) => void;
  print: (text: string) => void;
  onMessage: ChannelListenerDeps['onMessage'];
  aborted: () => boolean;
  signal?: AbortSignal;
  // 返回 true 表示终端已完整展示本轮回答，避免重复普通打印。
  observeReply?: (event: Parameters<NonNullable<ConstructorParameters<typeof Runtime>[5]>>[0]) => boolean | void;
};

// 组装渠道监听与 Runtime：start.ts 不再关心两者的依赖顺序。
export function createHost(deps: HostDeps): HostSetup {
  const listener = deps.plugin
    ? createChannelListener({
        plugin: deps.plugin,
        settings: deps.settings,
        bus: deps.bus,
        record: deps.record,
        onMessage: deps.onMessage,
        aborted: deps.aborted,
        ...(deps.signal ? { signal: deps.signal } : {}),
      })
    : undefined;
  const wiring = createChannelWiring({
    localChat: deps.localChat,
    channelId: deps.plugin?.id,
    channelLabel: deps.channelLabel,
    supportsImages: Boolean(deps.plugin?.capabilities?.images),
    channel: () => listener?.connection(),
    online: () => listener?.online() ?? false,
    listener,
    record: deps.record,
    aborted: deps.aborted,
  });
  const runtime = new Runtime(deps.settings, wiring.send, deps.record, wiring.notice, undefined, deps.observeReply, deps.bus, deps.localSession, deps.explicitResume);
  const startup = async () => {
    await runStartup({
      ws: deps.ws,
      runtime,
      progress: text => {
        deps.record(text);
        deps.bus.emit({ kind: 'progress', text, scope: 'sandbox', workspace: deps.ws.name });
      },
      notice: text => {
        deps.record(text);
        deps.bus.emit({ kind: 'progress', text, workspace: deps.ws.name });
      },
      detail: text => {
        deps.record(`[沙盒] ${text}`);
        deps.bus.emit({ kind: 'progress', text: `[沙盒] ${text}`, scope: 'sandbox', workspace: deps.ws.name });
      },
      failure: text => {
        deps.record(text);
        deps.bus.emit({ kind: 'progress', text, scope: 'sandbox', workspace: deps.ws.name });
      },
      aborted: deps.aborted,
    });
  };
  return { listener, runtime, startup };
}
