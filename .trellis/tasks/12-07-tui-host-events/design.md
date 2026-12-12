# TUI Host Event Architecture — Design

## 1. 目标与非目标

**目标**：`rig start` 从“终端程序”变成“事件驱动的 UI 客户端”，Console 与未来 TUI 共用同一事实源。

**非目标**（本阶段）：全屏 TUI 渲染、多会话标签页、鼠标支持、主题系统。

## 2. 分层

```
Channel 插件 ─┐
Runtime ──────┼──> HostEventBus ──> UiAdapter ──> ConsoleUi（默认）
Sandbox ──────┘                          └──────> TuiUi（后续）
InputRouter ──> Intent ──> Runtime / Host
```

铁律：

1. Runtime 只发布事实，不渲染。
2. InputRouter 只表达意图，不决策。
3. 所有可见输出经总线。

## 3. 事件模型

`src/host/events.ts`

```ts
type HostEvent =
  | { kind: 'reply'; type: 'delta' | 'complete' | 'abort'; view: SessionKey; text: string; delta?: string; revision: number }
  | { kind: 'agent.message'; view: SessionKey; text: string; images?: string[]; suppressDisplay?: boolean }
  | { kind: 'progress'; scope: 'sandbox' | 'app' | 'task' | 'plan'; text: string; taskId?: string }
  | { kind: 'task.notice'; chat: string; text: string }
  | { kind: 'channel.state'; channelId: string; state: 'ready' | 'offline' | 'error'; detail?: string }
  | { kind: 'status'; workspace: string; sandbox?: SandboxStatus; app?: AppStatus; execution?: ExecutionSummary; channels: ChannelStatus[] }
  | { kind: 'log'; text: string; taskId?: string };

type SessionKey = { workspace: string; chat: string; channelId?: string; sessionId: string };
```

设计要点：

- `SessionKey` 是稳定键，UI 用它归并到 `SessionView`。
- `progress` 带 `scope`，Console 渲染为 `[沙盒]`、`[应用]` 等前缀，TUI 可分栏。
- `agent.message` 与 `reply` 分离：前者是主动发言（可带图片、可抑制），后者是最新用户回合的回答。
- `status` 为聚合快照，Runtime 在状态变化时发布，UI 不需要轮询。

总线实现为同步 emit + 订阅者数组；订阅者异常被隔离，不影响发布方。

## 4. Runtime 迁移

保留现有构造参数作为“兼容适配器”，内部改为发布事件：

| 现状 | 迁移后 |
|---|---|
| `send(chat, text, options)` | `emit({ kind: 'agent.message', ... })` |
| `liveProgress(text)` | `emit({ kind: 'progress', scope, text })` |
| `taskNotice(chat, text)` | `emit({ kind: 'task.notice', ... })` |
| `observeReply(event)` | `emit({ kind: 'reply', ... })` |
| `record(event, task)` | `emit({ kind: 'log', ... })` + JSONL sink |

兼容策略：先提供 `RuntimeOptions` 对象，内部把事件桥接到旧回调；ConsoleUi 直接订阅总线。这样测试中手工构造的 `new Runtime(cfg, send, record, ...)` 可保留，新增可选 `bus` 参数。

## 5. UI 契约

`src/ui/types.ts`

```ts
type ViewSegment =
  | { type: 'text'; text: string }
  | { type: 'tool'; text: string }
  | { type: 'status'; text: string }
  | { type: 'error'; text: string };

interface SessionView {
  key: SessionKey;
  title: string;
  append(segment: ViewSegment): void;
  setStatus(status: 'idle' | 'thinking' | 'running' | 'done' | 'failed'): void;
}

interface UiAdapter {
  attach(bus: HostEventBus): void;
  render(snapshot: HostStatus): void;
  prompt(): Promise<Intent>;
  close(): Promise<void>;
}
```

`ConsoleUi` 把 `SessionView.append` 映射为现有的 `print` 逻辑，保持前缀格式：

- `reply` → `observeReply` 原有实现；
- `agent.message` → `[渠道] Furiosa > ...`；
- `progress` → `[沙盒] ...` / `[应用] ...`；
- `task.notice` → `[渠道] ...`（与现状一致，同时推 outbox）。

## 6. 输入路由

`src/input/router.ts`

```ts
type Intent =
  | { kind: 'send'; chat: string; text: string; attachments?: IncomingAttachment[]; reply?: ReplyCapability }
  | { kind: 'host-command'; command: string }
  | { kind: 'switch-workspace'; name: string }
  | { kind: 'cancel-turn' }
  | { kind: 'quit' }
  | { kind: 'status' }
  | { kind: 'help' }
  | { kind: 'image'; path: string };
```

- Console 模式：`Ctrl+C` → `quit`（保持现状）。
- TUI 模式（后续）：运行中 `Ctrl+C` → `cancel-turn`，空闲时 → 清空输入 / `quit`。
- `!` 命令的子进程输出通过 `progress` 或专用 `tool` 事件进入总线。

## 7. 日志

`core/logs.ts` 保持 `openLog` 接口，但由 `start.ts` 订阅 `log` 事件后写入。`rig logs` 读取格式不变。

## 8. 兼容与回滚

- 所有新文件独立；`start.ts` 的旧逻辑在 `ConsoleUi` 中一一对应。
- 若重构后测试失败，可回滚 `start.ts` 到旧实现，事件层不影响 Runtime 行为。
- Channel 契约零变更。

## 9. 风险

| 风险 | 缓解 |
|---|---|
| Console 输出格式漂移 | 以现有 stdout 断言为验收门槛 |
| `start.ts` 仍膨胀 | 验收要求 ≤150 行 |
| 事件类型失控 | 契约集中定义，新增需更新 `UiAdapter` |
| 子进程输出绕过总线 | 验收检查 `start.ts` 无直接 stdout 业务调用 |
