# TUI Host Event Architecture — Implementation Plan

## 前置

- 工作分支：从 `master` 切出 `feat/tui-host-events`（当前已有 `feat/streaming-replies` 未合并）。
- 验收命令：`npm test`（构建 + 104 项测试）。

## 步骤

### 1. 事件层（`src/host/`）

- [ ] 新建 `src/host/events.ts`：`HostEvent`、`SessionKey`、`HostStatus`、`HostEventBus`。
- [ ] 新建 `src/host/sessions.ts`：`SessionKey` 序列化与归并规则（workspace + channelId/chat）。
- [ ] 单元测试：订阅/取消、订阅者异常隔离、事件上下文完整。

### 2. Runtime 事件化

- [ ] `Runtime` 构造参数增加可选 `bus?: HostEventBus`。
- [ ] `send / liveProgress / taskNotice / observeReply / record` 内部改为 `emit`，无 bus 时桥接旧回调。
- [ ] 梳理 16 处 `this.send` 调用，补齐 `scope` 与 `taskId` 上下文。
- [ ] 回归：`test/runtime.test.mjs`、`test/reply.test.mjs` 不改断言即通过。

### 3. UI 契约与 ConsoleUi

- [ ] 新建 `src/ui/types.ts`：`UiAdapter`、`SessionView`、`ViewSegment`。
- [ ] 新建 `src/ui/console.ts`：从 `start.ts` 迁移 `print / printLine / observeReply / finishTerminalStream` 等，输出字节级一致。
- [ ] 新建 `src/ui/sessions.ts`：把事件写入对应 `SessionView`。

### 4. 输入路由

- [ ] 新建 `src/input/router.ts`：readline、`/` 命令、`!` 命令、粘贴、图片、快捷键 → `Intent`。
- [ ] `start.ts` 只负责把 `Intent` 分派给 Runtime / Host。

### 5. 组装与日志

- [ ] `start.ts` 缩减为组装：Bus + ConsoleUi + InputRouter + Runtime + channel 监听。
- [ ] `log` 事件 → `openLog` sink；确认 `rig logs` 输出不变。
- [ ] `!` 命令输出经总线。

### 6. 验收

- [ ] `npm test` 全绿。
- [ ] 手工：非 TTY `printf '\n' | rig start` 输出与重构前 diff 一致。
- [ ] 手工：交互终端提问、企微消息镜像、`!docker ps`、`/status` 行为不变。
- [ ] `wc -l src/cli/start.ts` ≤ 150。

## 回滚点

- 步骤 2 完成后即有可用回滚点（Runtime 事件化独立可回退）。
- 步骤 5 若出问题，保留 `ConsoleUi`、恢复旧 `start.ts` 即可。

## 后续任务（不在本任务）

- `12-08-tui-renderer`：TuiUi 单窗口。
- `12-09-tui-sessions`：多会话视图。
