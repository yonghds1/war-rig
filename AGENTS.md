# War Rig 项目设计理念与开发约定

## 核心设计理念：Agent-First（少控制、少管理）

**能交给 Agent 处理的，尽量交给 Agent 处理；宿主 Rig 只守安全边界与最小原语，不做过度控制和硬编码管理。**

### 1. 宿主与 Agent 的职责边界
- **宿主（Rig）只负责**：
  1. **安全隔离与路径边界**：工作区 `code/` 与容器 `/workspace` 的绑定映射、`confined()` 路径防穿越、禁止选项注入（如 `-` 开头参数）与敏感凭证隔离（`protectedPaths`、不注入宿主机密钥）。
  2. **原子能力（MCP 工具原语）**：只提供颗粒度足够、**业务无关**的正交执行原语（如 `dispatch`、`status`、`code_clone`、`sandbox_setup`、`app_register`、`app_start`、`app_stop`、`remember`），不写死业务/构建流程，不强制前置项目配置文件查表，并如实返回执行结果或原始错误信息。
  3. **进程与状态生命周期**：容器启停、任务并发队列、消息送达保障（outbox）。
- **Agent 负责**：
  1. **自然语言理解与意图路由**：从用户对话中提取参数（如 Git 仓库地址、分支名、目录名、任务范围、禁止事项），不依赖宿主写死的固定中文口令。
  2. **流程判断与异常处理**：空白工作区时主动引导下载代码；工具返回失败（如分支不存在、鉴权失败、容器未就绪）时由 Agent 理解错误并向用户解释、建议重试或修正参数。
  3. **多步编排**：由 Agent 自主决定先拉代码（`code_clone`）再配置沙盒（`sandbox_setup`），或先派发只读分析再登记应用（`app_register`）。
  4. **少确认、多通知**：尽量减少打断用户确认，能顺畅推进的阶段（如拉代码后生成并自动启用沙盒、出错后派发局部修复并 `followUp` 接力重试）直接推进，但每步状态变化、真正需要人工提供的信息（如外部密钥、业务数据基线）和失败原因必须及时通知到用户。
  5. **两阶段职责解耦**：沙盒初始化只在宿主机只读扫描构建清单生成 `Dockerfile` 并建起容器；dev 环境准备（`.env.local`、隔离 `infra`、启动脚本、编译与健康实测）全部交给容器就绪后的执行 Agent 在容器 `/workspace` 内实地完成并验证，再交主 Agent `app_register` + `app_start`。

### 2. 开发反模式（避免新增）
- **避免口令式硬拦截**：不要在 `receive()` 中用正则硬匹配自然语言意图；若需支持新操作，优先暴露为 MCP 工具交给主 Agent 调用，已有快捷命令仅作向后兼容。
- **避免过度参数正则**：对传给外部工具（如 `git`）的参数，只需做安全边界校验（防 shell 注入、防选项注入、防路径穿越），不要替下游工具重写复杂的格式校验，让下游工具返回原生错误信息给 Agent 即可。
- **避免替 Agent 写死长流程状态机**：优先在上下文中注入客观状态（如 `code/` 是否有源码、沙盒是否就绪），让 Agent 自行决定提示话术与下一步工具调用。
- **不重复造 Agent 自带能力的 MCP 轮子**：文件读取、目录扫描等 Agent 原生具备的只读能力直接交给 Agent（配合 `ws.root` 与只读模式），只注入外部 MCP 或宿主写边界/提交原语（如 `sandbox_propose`、`code_clone`、`app_register`）。

### 3. Agent 的 MCP 与工具边界
- **沙盒初始化只读任务（内部一次性调用）**：仅在缺少 `Dockerfile` 时运行于 `ws.root` 只读模式（Codex `read-only` / Claude `Read,Glob,Grep`），仅注入唯一的写边界原语 `sandbox_propose`（负责基础契约校验、安全落盘 `.rig/sandbox/Dockerfile` 并自动启用），不承担 `.env.local` 与 dev 启动脚本编制。
- **容器执行子 Agent（开发/排障/dev 联调/测试/审查）**：在容器 `/workspace` 内直接使用原生读写与命令能力；**不注入任何 Rig 内部 MCP**，仅在用户配置外部 `mcpServers` 时经 `mcpRelay` 转发外部 MCP。
- **主 Agent（Furiosa）**：作为宿主机协调者，仅通过正交的宿主原语（`dispatch`、`status`、`stop`、`code_clone`、`sandbox_setup`、`app_register`、`app_start`、`app_stop`、`remember`）操作宿主状态与编排多步接力（`followUp`），避免继续新增微管理小工具。
