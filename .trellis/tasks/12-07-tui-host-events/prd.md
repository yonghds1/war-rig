# TUI host event architecture

## Goal

事件化重构 `cli/start.ts` 与 Runtime 输出，让 Console 与 TUI 成为同一事实源的两个渲染器，为后续全屏 TUI 和多会话视图打地基。

## Background

- `src/cli/start.ts`（399 行）同时承担输入解析、快捷键、渠道消息渲染、回答流、沙盒进度、任务通知、outbox 与心跳。
- 可见输出分散在 5 条通道：`ReplyObserver`（回答流）、`liveProgress`（执行进度）、`send`（主 Agent 发言，16 处调用）、`taskNotice`（任务通知）、`log.record`（JSONL 日志）。
- 现有测试（`setup.test.mjs`、`channels.test.mjs`）通过 spawnSync 断言纯文本 stdout，是 Console 渲染的回归网。
- 企业微信流式投递与终端展示已解耦；`suppressDisplay` 用于避免最终回答重复打印。

## Requirements

### R1 事件总线

- 新增 `HostEventBus`，事件类型至少覆盖：回答流（delta/complete/abort）、主 Agent 发言、进度、任务通知、渠道状态、状态快照、日志。
- 每条事件携带完整上下文：`workspace`、`chat`、`channelId?`、`taskId?`、`sessionId`。
- 事件描述事实，不包含展示格式；`[demo] Furiosa >` 一类字符串不得出现在 Runtime 中。

### R2 UI 适配器

- 定义 `UiAdapter` / `SessionView` / `ViewSegment` 契约；`ViewSegment` 区分正文、工具执行、状态、错误等类型。
- 先实现 `ConsoleUi`：输出与现状字节级一致。
- 全屏 TUI 不在本任务范围内，但接口必须能支撑它。

### R3 输入路由

- 把 readline、快捷键、`!` 命令、`/status`、`/help`、多行粘贴、图片剪贴板拆到独立 `InputRouter`。
- 输入解析为意图：发送文本、执行宿主机命令、切换工作区、取消当前回合、退出、附加图片。
- Ctrl+C 语义在 Router 层可表达，Console 模式保持现有退出行为。

### R4 日志双写

- `log.record` 改为发布 `log` 事件并写入 JSONL sink。
- `rig logs` 行为保持不变。

### R5 输出收敛

- 所有可见输出必须经总线，包括 `!` 命令子进程输出与 Docker 构建进度，避免 TUI 画面撕裂。

## Constraints

- `src/cli/start.ts` 重构后应缩减为组装代码（目标 < 150 行）。
- 不修改 Channel 插件契约（`CHANNEL_API_VERSION = 2` 保持稳定）。
- 不改变 Runtime 的调度逻辑与安全边界。
- 非 TTY/管道场景自动使用 ConsoleUi。
- 不引入新的运行时依赖。

## Acceptance Criteria

- [ ] 现有 `npm test` 全部通过，`setup.test.mjs` 与 `channels.test.mjs` 的 stdout 断言无需修改。
- [ ] 非 TTY 运行 `rig start` 输出格式与重构前一致。
- [ ] 所有 Runtime 可见输出经 `HostEventBus`，`start.ts` 内无直接 `console.log`/`process.stdout.write` 的业务调用。
- [ ] `rig logs` 输出格式不变。
- [ ] 企业微信来源回答仍在终端实时镜像，且不重复打印最终结果。
- [ ] `src/cli/start.ts` ≤ 150 行。

## Notes

- P0 只做事件化，不做渲染器；TUI（P1）、多会话视图（P2）另行开子任务。
- 后续 TUI 子任务引用本任务的 `UiAdapter` / `SessionView` 契约。
