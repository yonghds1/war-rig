# War Rig 使用说明

Rig 是面向个人开发工作区的 Node.js CLI。主 Agent 在宿主机接收本地或企微私聊消息，通过 MCP 将开发工作派发给容器里的 Codex 或 Claude Code。

## 安装和试用

需要 Node.js 18.17+、Docker，以及宿主机上已配置的 Codex 或 Claude Code。

```bash
npm ci
npm test
npm pack
npm install -g ./war-rig-0.1.0.tgz
rig --version
rig doctor
rig init
rig workspace add demo /absolute/path/to/workspace
rig workspace init demo
rig workspace activate demo
rig workspace start demo
rig ask '查看当前工作区的执行状态'
```

### 更新本机 CLI

先用 `Ctrl+C` 退出正在运行的 `rig start`，再安装本次 `npm pack` 生成的包。对于本次更新使用 `war-rig-0.1.0.tgz`，不要重装旧版本包。执行 `rig --version` 验证安装版本，再重新运行 `rig start`；启动终端和 `rig logs` 也会记录实际运行版本。更新 CLI 不会清除工作区配置或容器数据。

`workspace init` 生成沙盒底座草稿（`Dockerfile` 与 `dev/sandbox-plan.json`）。启用前审阅 `.rig/sandbox/Dockerfile` 和 `.rig/sandbox/sandbox.json`。开发镜像须包含要派发的 CLI，容器认证可通过对应的 `OPENAI_API_KEY` 或 `ANTHROPIC_API_KEY` 环境变量提供。工作区的 `code/` 读写挂载到 `/workspace`，`dev/` 保留在宿主机。将服务数据、密钥和个人配置保存在挂载范围外。dev 环境（`.env.local`、隔离 `infra` 与启动脚本）可在沙盒就绪后交由容器执行 Agent 在 `/workspace` 内准备与实测，并通过 `app_register` / `app_start` 启停。

用 `rig workspace refresh <service> [name]` 执行 `app.refresh` 中登记的服务命令。命令结束后运行 `app.health`，开发容器继续运行。主 Agent 也可在开发执行期间通过 MCP 请求后台刷新，再通过状态工具查询结果。`rig workspace doctor` 检查已运行容器里的 CLI 是否能完成实际无头调用。

`rig init` 先让你选择探测范围。回车默认只探测 Codex，输入 `2` 只探测 Claude Code，输入 `1,2` 同时探测。非交互模式默认 Codex，可用 `--agents claude` 或 `--agents codex,claude` 指定范围。至少一个所选宿主 Agent 实际调用 MCP 探针成功后，随后自动登记或复用当前目录，将其设为默认工作区，再依次提示配置全局 Git 提交身份和绑定聊天渠道。Git 和聊天渠道可直接回车跳过，已有设置会自动沿用。选择已注册渠道可立即配对，直接回车或加 `--skip-channel` 可跳过，之后通过 `rig channel setup` 绑定。在私聊中可以用 `/ws <name>` 切换工作区。用 `rig config progress <minutes>` 设置预约汇报间隔。

## 执行 Codex 使用自定义模型网关

### 初始化默认复用兼容的宿主 Codex 配置

`rig init` 验证宿主 Codex 通过且检测到兼容网关时，默认启用复用，不询问确认；已有显式开关设置不变。不兼容时保留原有接入方式。已初始化的安装升级后不会自动改写设置，可直接用 `rig codex reuse-host on` 开启，无需重跑初始化。

```bash
rig workspace doctor workspacelcp4
```

Rig 读取宿主 Codex 当前的顶层 `model` 和自定义 `model_provider`，支持 Responses API 与 Bearer 凭证（`env_key` 或 `experimental_bearer_token`）。凭证留在宿主，沙盒使用仅在验证或派发期间有效的转发令牌，不需要逐工作区登记。工作区手动配置优先。转发只发往配置中的模型网关和模型，绑定宿主回环地址；容器必须能经 `host.docker.internal` 访问该监听。宿主本地网关直连，HTTPS 上游按宿主进程的代理环境变量处理。暂不支持自动复用 ChatGPT 登录态、其他认证机制或隐式模型配置；需要时保留下方手动方式。用 `rig codex reuse-host off` 关闭。

### 工作区使用独立网关

容器内仍运行自己的 Codex CLI，不读取宿主机 `~/.codex`。针对兼容 OpenAI Responses API、用 Bearer 密钥认证的网关，可以给工作区单独登记：

```bash
rig workspace codex set demo http://host.docker.internal:PORT/v1 MODEL RIG_CODEX_API_KEY
```

将 `PORT`、API 基础路径和 `MODEL` 替换成实际值；远程网关使用容器可达的真实 URL。通过本机密钥管理工具在启动 Rig 的终端导出 `RIG_CODEX_API_KEY`，不要把密钥值写入命令、配置文件或镜像。配置只保存 URL、模型和环境变量名。网关不应暴露给非授权网络；跨机使用 HTTPS。然后运行 `rig workspace doctor demo`，验证通过后在同一终端运行 `rig start`。`doctor` 和派发共用同一份接入配置；变更端点、模型或凭证变量名后需重新验证。使用该配置时，角色模型不能覆盖它。

没有登记工作区配置时，保留原有的 `OPENAI_API_KEY` / `OPENAI_BASE_URL` 转发；用 `rig workspace codex clear demo` 恢复。Rig 不会自动导入宿主机 provider 或登录凭证。现有容器已有 Codex 时，无需重建镜像。

## 历史验收记录

以下为原 README 保留的阶段性记录，不代表当前版本已完成完整验收。

npm 打包、两种 CLI 的无头会话恢复、Claude Code 的实际 MCP 调用、替身跨 CLI 派发，以及临时 Docker 工作区已验证。Codex 的 MCP 工具执行、真实企微私聊主动回复、LCP 服务刷新和开发容器里的模型认证仍待联调。现有 LCP 启动脚本依赖宿主 Docker Compose，需要接入独立的服务控制后再用 Rig 联调。实际执行队列和去重当前保存在进程内。`rig start` 直接生成的企微受理与结果通知会先落盘，收到企微回执才移除，断线或进程重启后可以补发通知，不会重跑任务；回执丢失可能导致通知重复。长任务通知发摘要，完整保留的结果通过宿主 `rig task <编号>` 查看。明确超长被拒或本地格式错误的通知转存到待发目录的 `rejected/`，未知错误保留重试。任务只保存元数据、状态和有限长度的结果，非终态记录在独立 CLI 中显示 `unknown`，不自动恢复执行。

## 怎么测试

### 本地自动验收

```bash
cd /path/to/war-rig
npm ci
RIG_DOCKER_TEST=1 npm test
```

Docker 测试使用临时工作区和 Agent 替身。它通过实际的 Rig CLI 派发，在 Docker 容器里写出 `marker.txt`，检查宿主机读到相同内容，再检查主会话收到了执行结果。测试结束后清理临时容器和镜像。有 Docker 即可运行，首次可能需要拉取 `alpine:3`。

### 本机真实对话

安装本地包后，使用已有 Codex 或 Claude Code 登录。若 Claude Code 已通过 `rig init`，可用它验证主会话的 MCP 工具调用。

```bash
rig init --agents claude
rig config main claude
rig workspace add demo /absolute/path/to/workspace
rig ask '调用 Rig 的 status 工具，告诉我当前执行状态'
```

任务状态 `idle` 仅表示没有任务；Rig MCP `status` 的 `sandbox.state` 单独区分 `preparing`、`ready`、`unverified`、`not_running` 和 `docker_unavailable`、`environment_stale`。状态会分别列出通过模型验证的 Agent 与已检查的工具结果；明确工具失败会阻止派发，只有工具重测通过或环境／配置变更才清除原结论。工具尚未探测的旧记录仍兼容。需要读取实际源码的分析请求（包括只读）由主 Agent 通过 `dispatch` 提交，宿主 Rig 负责检查就绪，不要先在主会话 shell 运行 `doctor`。`rig ask` 的状态和简单对话可在沙盒启动前验证。测试开发执行时，再按安装步骤启用并启动工作区。`workspace start` 自动验证容器内的 Agent，`workspace doctor` 可手动重测。验证结果绑定容器 ID，替换容器后旧结果失效。`rig doctor` 汇总对话、渠道、派发、应用和 Git 状态。该检查需要容器镜像中已安装 CLI，且有可用的模型认证。

分析与修改沿用同一个开发容器。`dispatch` 的 `task` 保留用户的操作范围（例如先分析、不修改文件、等待确认）；这是 Agent 的任务要求，不是文件系统写保护。`workspace doctor` 默认只验证模型回复；加 `--tools`（如 `rig workspace doctor demo --tools`）还会让通过模型验证的 Agent 读出容器 `/tmp` 中随机生成的测试文件，不改项目源码。工具探测失败不等于模型不通，也不等于读写或构建验收完成；详细结果会分别输出。启动时会复用仍有效的模型验证，只补验其他已登记 Agent。

### Codex 在 Docker 内遇到 `bwrap` 命名空间错误

要保留 Codex 原生沙盒，在该工作区启用专用 seccomp 策略，停止并重新创建 Rig 开发容器（复用镜像和现有挂载），再验证工具：

```bash
rig workspace codex sandbox workspacelcp4 native-userns
rig workspace stop workspacelcp4
rig workspace recreate workspacelcp4
rig workspace doctor workspacelcp4 --tools
```

`native-userns` 使用随包分发的 Moby 默认策略衍生版本，为嵌套用户命名空间和挂载操作放行所需调用。作用域是该开发容器，不是单个 Codex 进程；不适用于不信任的工作区。它不关闭 seccomp，不添加 capabilities，不改宿主全局策略。Codex 仍使用 `workspace-write`。`recreate` 保留 bind mount，丢弃旧容器可写层，不重编镜像。若工作区另有登记的容器内应用，`workspace stop` 也会执行其停止命令。

默认保留 Codex 内层沙盒。如果环境不支持嵌套用户命名空间，可对指定的、信任的开发工作区显式选用 Docker 外层隔离：

```bash
rig workspace codex sandbox workspacelcp4 docker
rig workspace doctor workspacelcp4 --tools
```

这让容器内的 Codex 不再启动自己的沙盒，并跳过 Codex 的交互审批。Rig 会核对 Docker 配置、实际进程的 seccomp 与权限、允许的挂载和容器 ID；不符合时拒绝执行，不修改宿主安全设置。Docker 外层隔离仍在，但 Codex 可读写容器内可写路径并使用容器可达网络。只用于可信任务和你允许 Agent 直接读写的源码；宿主主 Agent 不受影响。要恢复默认行为，运行 `rig workspace codex sandbox workspacelcp4 native` 并重新探测。

### 使用真实 Agent 的容器试用

用一个独立的临时工作区验证开发执行。下面以容器中的 Claude Code 为例。启动 Rig 的终端需要提供已获授权的 `ANTHROPIC_API_KEY`，使用自定义模型地址时同时提供 `ANTHROPIC_BASE_URL`。

```bash
rig_demo=$(mktemp -d)
mkdir -p "$rig_demo/.rig/sandbox" "$rig_demo/code" "$rig_demo/dev"
printf '# Rig demo\n' > "$rig_demo/code/README.md"
cat > "$rig_demo/.rig/sandbox/Dockerfile" <<'DOCKERFILE'
FROM node:22-bookworm
RUN npm install -g @anthropic-ai/claude-code@2.1.325
DOCKERFILE
printf '%s\n' '{"version":1,"dockerfile":".rig/sandbox/Dockerfile"}' > "$rig_demo/.rig/sandbox/sandbox.json"
rig workspace add container-demo "$rig_demo"
rig workspace use container-demo
rig workspace activate
rig workspace start
rig ask '派发给 Claude Code，只读取 README.md 并汇报第一行。'
rig workspace stop
```

预期最终汇报包含 `Rig demo`。重复登记时使用一个新的工作区名称。

### 企业微信私聊

初始化菜单按已注册渠道列出可绑定入口，回车默认跳过。可在初始化时选择企业微信，也可以稍后运行以下命令（`rig wecom setup` 仍作为兼容别名保留）。

```bash
rig channel setup wecom
```

使用企业微信扫描终端二维码，也可以打开终端打印的授权链接查看二维码。扫码确认创建机器人后，Rig 会获取凭证并建立长连接。连接成功后，请确保机器人仅对本人可见，并在一分钟内向机器人私聊发送 `hi rig`。`hi,rig`、`Hi_rig`、`hi-rig` 等格式也可以。Rig 使用窗口内首条匹配私聊的发送者完成绑定，并将凭证保存在本机私有配置中。再运行 `rig start`。已有机器人可用 `rig channel setup wecom --manual` 输入 Bot ID 和 Secret。旧版手动绑定仍可使用 `RIG_WECOM_SECRET`，该环境变量优先于已保存的 Secret。

看到「企业微信已连接，可以发送私聊消息」后，从绑定的企微账号私聊机器人，先发「调用 Rig 的 status 工具，告诉我当前执行状态」。收到回复后，可在已通过 `workspace doctor` 的测试工作区派发一次「读取 README，返回第一行标题」。正常情况下主会话先确认派发，结束后在原私聊汇报标题。用 `Ctrl+C` 停止 Rig。

## 可选的 Git 提交身份

`rig init` 后可随时设置提交身份。工作区设置优先于全局设置，两者均未设置时，子 Agent 使用仓库和容器已有的 Git 配置。

```bash
rig git identity 'Your Name' 'you@example.com'
rig git identity 'Work Name' 'you@company.example' lcp-dev
```

子 Agent 在各项目仓库中操作 Git。推送使用对应仓库的远程认证，提交姓名和邮箱仅用于生成提交记录。

## 在企微里准备沙盒

运行 `rig start` 后可直接在终端向 Furiosa 输入消息。默认仅查看已运行的容器，不构建或启动沙盒；需要提前准备时使用 `rig start --prepare`，或发「启动沙盒」按提示操作。尚未启用配置时，可用 `rig workspace init` 生成草稿，审阅后执行 `rig workspace activate`。镜像记录已启用 Dockerfile 的指纹，并在准备阶段核对镜像 ID 和指纹；不一致时提示停止后重建，不自动替换在用容器。旧镜像没有指纹时仍可复用，重建后才可核验 Dockerfile。应用服务可按需启动。企微是可选渠道，连接后会收到启动进度。企微私聊消息和回复也会带来源标签显示在终端。终端依次显示检查配置、构建镜像（如需）、启动容器和验证执行 Agent。Docker 构建只显示步骤编号、状态和等待时间，不显示原始输出；未完成构建时 `docker ps` 不会出现新容器。准备中或验证失败时，Furiosa 仍可对话，但开发请求不受理、不排队；就绪后请重新提出。

输入 `Ctrl+C` 退出 Rig。使用 `rig logs` 查看最近一次运行，`rig logs --follow` 跟踪更新，或用 `rig logs --task <id>` 查某个执行。日志默认保存运行事件，省略对话正文。

现有 LCP 的应用服务由宿主机 Compose 管理。开发容器会挂载源码工作区，需将 `dev/lcp4/.env.secrets` 和 `dev/lcp4/data/` 放在开发容器看不到的位置。当前企微生成的方案配置开发容器，LCP 应用的宿主机 Compose 控制仍待接入。

沙盒初始化阶段只做静态依赖扫描并产出 `.rig/sandbox/Dockerfile` 与 `dev/sandbox-plan.json`（完整说明写入 `dev/sandbox-plan.json`，本地 `workspace init` 也会完整显示）。`code/<项目>` 映射到容器 `/workspace/<项目>`，不是 `/workspace/code/<项目>`；`application.cwd` 仍使用宿主工作区相对路径。`workspace activate` 只启用沙盒配置，`workspace start` / `workspace restart` 准备或重启开发容器并验证 Agent；dev 联调配置由容器执行 Agent 在容器就绪后实地生成并实测，再经 `app_register` 登记，或由维护者在 `dev/app.json` 维护并用 `rig workspace app-activate [name]` 启用，随后可用 `rig workspace app-start` / `app-stop` / `app-restart` / `app-clean` 管理应用与隔离中间件生命周期。Rig 从 `.rig/sandbox/` 启用沙盒草稿，也兼容旧版 `.rig/sandbox.json`。草稿可声明 `protectedPaths`，例如 `["code/project/.env.secrets", "code/project/data"]`。这些路径位于 `code/` 且存在时，Rig 会阻止启动。

## 角色和模型

Furiosa（`main`）负责对话、调度与多步接力编排；内部 `sandbox-setup` 仅在缺少 `Dockerfile` 时按需执行一次性只读沙盒扫描。执行职位包括 `developer`（开发工程师）、`tester`（测试工程师）、`troubleshooter`（故障排查工程师）和 `reviewer`（代码审查员）。

`~/.rig/roles/<角色标识>.md` 可自定义角色。执行角色还可以在工作区 `.rig/roles/` 中覆盖或新增，优先级为工作区、全局、内置。Markdown 首行 `# 显示名` 可以设置显示名称，后续内容是角色说明。Furiosa 的定义从宿主配置目录读取。

```bash
mkdir -p .rig/roles
printf '# 数据库工程师\n检查数据库结构变更与回滚方案，报告验证结果。\n' > .rig/roles/database-engineer.md
rig role list
rig model add codex deep '<你的 Codex 可用模型 ID>'
rig model default codex '<你的默认 Codex 模型或别名>'
rig role bind database-engineer codex deep
rig model list
```

模型解析优先级为：`dispatch` 显式传入的 `model` > 角色绑定（`rig role bind`；沙盒规划与未受单模型网关约束的派发若未单独绑定会继承 `main` 的角色绑定）> Rig 全局默认模型（`rig model default`）> 底层 CLI 自身默认配置（例如 `~/.codex/config.toml`）。未配置 `rig model default` 或角色绑定时，Rig 不传 `--model`，由 CLI 自身默认决定；可用 `rig model default <codex|claude> clear`、`rig role unbind <role>` 或 `rig model remove <codex|claude> <alias>` 恢复。若开启 `reuseHostCodex`，容器内 Codex 子 Agent 仍受宿主机 `~/.codex/config.toml` 授权网关的单模型边界约束。若使用 CLI 自身默认模型并切换了外部配置，可用 `rig workspace session-reset [name]` 重置工作区主会话以从新模型开启线程。

每种 CLI 可注册多个模型别名。`rig role bind` 保存角色的全局模型偏好。同一 CLI 和模型可以用于多个角色。重启 `rig start` 后加载新的模型登记、默认模型和绑定。可以在企微发「让数据库工程师用 Codex 的 deep 模型检查本次变更」。实际派发仍要求该 CLI 在当前开发容器中通过验证。
