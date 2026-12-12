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

### 主会话流式回复与 channel 插件

`rig start` 的交互终端现在会实时镜像本地输入和企业微信等渠道来源的主会话回答，并标注渠道与工作区；渠道投递和终端展示互不阻塞。终端展示通过 `ReplyObserver` 接收 `delta / complete / abort` 事件，全屏 TUI 复用同一展示接口。企业微信对带回复关联信息的用户消息采用原生流式回复：同一条回答持续更新，结束后提交最终正文。未产生文本增量时仍会发送完整回答。执行子 Agent 的进度、任务完成通知、启动进度、主动消息和 outbox 补发仍使用普通通知，不共享用户回答的流。

Channel SDK 契约版本为 `CHANNEL_API_VERSION = 2`（导入入口：`@yonghds1/war-rig/sdk`）。这是破坏性更新：channel 入口必须显式声明 `apiVersion: 2`；缺省版本或旧版本将被拒绝。连接的 `send(chat, text, options)` 改为 `notify(chat, text, options)`，不提供旧接口别名。插件安装清单 `rig-plugin.json` 的版本仍为 `PLUGIN_API_VERSION = 1`，与入口导出的 channel 契约版本分别校验。

插件在入站 `ChannelMessage.reply` 中提供临时的 `ReplyCapability`，其 `createSession()` 为本条消息创建一个 `ReplySession`：

- `publish(event)`：非阻塞地接受可见文本事件。`text_delta` 同时提供新增 `delta`、当前完整 `text` 和递增的 `revision`；`text_snapshot` 表示正文修订。原生追加渠道可消费 delta，覆盖型渠道可直接使用完整 text，纯缓冲渠道可以不发送中间更新。
- `complete({ text, revision })`：最终快照具有权威性，可能与中间正文不同；必须等待投递确认，失败则 reject，重复调用不能产生多条最终回复。
- `abort(reason)`：尽力关闭已开始的远端流、取消待发更新并释放资源，不能将未完成的模型任务标为成功。

插件负责平台节流、长度/时限、单请求在途、过期 revision 丢弃和断线失效；不能为每个 token 创建网络请求，也不能无限排队旧快照。`reply` 只在本进程和本条消息的生命周期内有效，不写入会话文件、任务记录或 outbox，也不作为 Agent 上下文传递。Runtime 不读取平台私有参数；不提供 reply 的插件继续在最终回答时调用普通 `notify`。流式能力创建、发布或最终投递失败时，Rig 尽力清理流，并通过当前普通通知路径发送完整回答；这不是跨重启恢复或 exactly-once 投递保证。

企业微信插件把回调 `req_id` 和生成的 `stream.id` 封装在回复能力内部，通过 `aibot_respond_msg` 的 `stream` 类型发送累计正文，并用 `finish=true` 结束。普通 `notify` 仍使用 `aibot_send_msg`。本版本保守采用从回调接收起 5 分钟的回复能力有效期、20,480 UTF-8 字节正文预算和至少 2.1 秒的流式发送间隔；这是插件策略，不代表官方流式上限。官方当前说明为收到回调后 24 小时内可回复、首次流式发送起 10 分钟内结束；文档没有明确列出流式正文的字节上限，也未明确刷新如何计入频控。超过本版本流式预算时会尝试普通通知降级；普通通知按 Unicode 码点无损拆分为不超过 20,480 UTF-8 字节的分片，逐片确认并间隔至少 2.1 秒发送，保留完整正文。任意一片失败即上抛，不自动重试；仍受连接及频控约束，不保证 exactly-once 或离线恢复。具体协议见[企业微信官方文档](https://developer.work.weixin.qq.com/document/path/101463)。

## 可选的 Git 提交身份

沙盒准备和派发前自动同步 Git 默认身份。来源依次为 Rig 工作区配置、Rig 全局配置、宿主 Git 全局配置。仓库级 Git 配置优先。普通容器会话和子 Agent 共用这份默认身份。宿主身份变化后，下次准备沙盒或派发时会重新同步。旧版保存的 Rig 全局身份继续生效，可用 `rig git identity clear` 恢复继承宿主配置。`/status` 和 `rig workspace doctor` 可查看同步状态。
未显式设置 Rig 工作区或全局身份时，Rig 也会在 `code/` 本身和其直属普通 Git 仓库的上下文中解析宿主全局 `includeIf`（包括 `gitdir` 和 `hasconfig:remote.*.url`），仅同步姓名和邮箱。仓库本地配置仍优先；不复制 SSH 或 HTTPS 凭证。`promote` 将显式的工作区身份复制为全局默认，已有不同的全局身份时需加 `--force`。

```bash
rig git identity 'Your Name' 'you@example.com'
rig git identity 'Work Name' 'you@company.example' lcp-dev
rig git identity promote lcp-dev
```

子 Agent 在各项目仓库中操作 Git。推送使用对应仓库的远程认证，提交姓名和邮箱仅用于生成提交记录。

## 在企微里准备沙盒

### 全屏终端界面

在支持全屏的交互终端中运行 `rig start --tui`。不加 `--tui` 保留原来的逐行 Console；使用管道时显式 `--tui` 会报错。全屏模式中，本地和企微消息共享同一条显示时间线，后台任务和沙盒进度以可折叠卡片展示；较窄的窗口自动隐藏状态侧栏。

| 快捷键 | 操作 |
| --- | --- |
| `Enter` / `Ctrl+Enter` / `Ctrl+J` | 发送 / 插入换行（需终端支持） / 兼容换行；终端粘贴只进入草稿 |
| `PgUp` / `PgDn` | 滚动对话；也可在对话区用滚轮、拖动滑块或点击轨道翻页 |
| `Ctrl+L` | 回到最新并恢复跟随 |
| `Ctrl+K` / `Esc` | 打开命令面板 / 关闭面板 |
| `F2` | 展开或折叠最近活动 |
| `Ctrl+Shift+V` | 粘贴文本，不自动发送 |
| `Ctrl+V` / `Ctrl+P` | 附加剪贴板图片 |
| `Ctrl+Q` | 退出全屏 Rig，恢复终端 |

对话超过一屏时才显示滚动条。向上阅读会暂停跟随，到底后恢复。若需要终端原生拖选，可在 `Ctrl+K` 中选择「关闭鼠标操作」；部分终端也支持按住 `Shift` 拖选。

在对话正文拖选后按 `Ctrl+Shift+C` 复制；如果终端拦截该快捷键，可用 `Ctrl+C`、`Ctrl+Y` 或命令面板复制选区，`Esc` 清除选区。`Ctrl+K` 提供「复制最近回复」「查找并复制旧回复」，完整回复保留 Markdown 和原始换行。系统剪贴板不可用时尝试终端 OSC 52；若提示已发送请求，请粘贴确认，终端可能禁用该能力。


运行 `rig start` 后可直接在终端向 Furiosa 输入消息。逐行模式和 `--tui` 都会在启动时自动准备沙盒，无需手动发送启动指令。尚未启用配置时，可用 `rig workspace init` 生成草稿，审阅后执行 `rig workspace activate`。镜像记录已启用 Dockerfile 的指纹，并在准备阶段核对镜像 ID 和指纹；不一致时提示停止后重建，不自动替换在用容器。旧镜像没有指纹时仍可复用，重建后才可核验 Dockerfile。应用服务可按需启动。企微是可选渠道，连接后会收到启动进度。企微私聊消息和回复也会带来源标签显示在终端。终端依次显示检查配置、构建镜像（如需）、启动容器和验证执行 Agent。Docker 构建只显示步骤编号、状态和等待时间，不显示原始输出；未完成构建时 `docker ps` 不会出现新容器。准备中或验证失败时，Furiosa 仍可对话，但开发请求不受理、不排队；就绪后请重新提出。

沙盒允许派发后，Rig 在同一工作区按受理顺序串行执行。不同工作区的容器已就绪且源码目录不重叠时可并行；同一运行时最多九个未结束的执行或等待任务。排队不计入执行时限；`status` 可查看当前会话的任务，`stop` 可指定 `taskId` 取消，TUI 可从任务列表选择并确认停止。队列不跨 Rig 重启恢复。

输入 `Ctrl+C` 退出 Rig。使用 `rig logs` 查看最近一次运行，`rig logs --follow` 跟踪更新，或用 `rig logs --task <id>` 查某个执行。日志默认保存运行事件，省略对话正文。

现有 LCP 的应用服务由宿主机 Compose 管理。开发容器会挂载源码工作区，需将 `dev/lcp4/.env.secrets` 和 `dev/lcp4/data/` 放在开发容器看不到的位置。当前企微生成的方案配置开发容器，LCP 应用的宿主机 Compose 控制仍待接入。

沙盒初始化阶段只做静态依赖扫描并产出 `.rig/sandbox/Dockerfile` 与 `dev/sandbox-plan.json`（完整说明写入 `dev/sandbox-plan.json`，本地 `workspace init` 也会完整显示）。`code/<项目>` 映射到容器 `/workspace/<项目>`，不是 `/workspace/code/<项目>`；`application.cwd` 仍使用宿主工作区相对路径。`workspace activate` 只启用沙盒配置，`workspace start` / `workspace restart` 准备或重启开发容器并验证 Agent；dev 联调配置由容器执行 Agent 在容器就绪后实地生成并实测，再经 `app_register` 登记，或由维护者在 `dev/app.json` 维护并用 `rig workspace app-activate [name]` 启用，随后可用 `rig workspace app-start` / `app-stop` / `app-restart` / `app-clean` 管理应用与隔离中间件生命周期。Rig 从 `.rig/sandbox/` 启用沙盒草稿，也兼容旧版 `.rig/sandbox.json`。草稿可声明 `protectedPaths`，例如 `["code/project/.env.secrets", "code/project/data"]`。这些路径位于 `code/` 且存在时，Rig 会阻止启动。

## 角色和模型

Furiosa（`main`）负责对话、调度与多步接力编排；内部 `sandbox-setup` 仅在缺少 `Dockerfile` 时按需执行一次性只读沙盒扫描。执行职位包括 `developer`（开发工程师）、`tester`（测试工程师）、`troubleshooter`（故障排查工程师）和 `reviewer`（代码审查员）。

`~/.war-rig/roles/<角色标识>.md` 可自定义角色。执行角色还可以在工作区 `.rig/roles/` 中覆盖或新增，优先级为工作区、全局、内置。Markdown 首行 `# 显示名` 可以设置显示名称，后续内容是角色说明。Furiosa 的定义从宿主配置目录读取。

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

### 通过主 Agent 切换预览模式

远程通过企业微信开发时，默认使用 **dev 热更新预览**；可直接对主 Agent 说“切换到构建版预览”或“切回 dev”。这是自然语言请求，不是固定快捷口令。

- `dev` 与 `preview` 互斥运行，复用同一个容器入口端口、宿主映射和穿透地址，不需要分别制作应用镜像。首次默认 dev，后续启动/重启保留最后成功选择。
- 执行 Agent 在项目内准备 `start/stop/health/status` 和 `switch dev|preview` 脚本，负责模式记录、进程管理、切换锁和验证；Rig 不硬编码项目构建命令或代理实现。主 Agent 通过 `dispatch` 执行切换，不在宿主机运行项目命令。
- 切到 preview 先构建并校验产物，再停止旧服务、释放端口、启动新服务；页面和必要 API 健康检查通过才记录新模式。构建失败保留原服务；新模式启动失败则清理目标并尝试恢复旧模式，恢复失败必须明确报告。切换有短暂中断，不承诺零停机。
- preview 使用构建产物（SSR 使用对应框架服务），但仍使用隔离的开发后端、数据和凭证；前后端通过同源入口访问，不能因此接入生产环境。
- 老工作区需要先由执行 Agent 补齐并验证切换脚本，更新 Rig 不会自动改写已有项目。已有开发任务运行时仍遵守并发门禁。切换完成以容器内实测结果为准，`app_start` 就绪不代表公网穿透可用，也不单独证明当前模式。

### 模型网关错误与执行失败恢复

宿主 Codex 转发在上游非成功响应时保留状态码（重定向转为 502），仅转发 `Retry-After`、`X-Request-Id`、`OpenAI-Request-Id`、`X-CPA-Trace-Id` 安全头（可打印 ASCII、最多 256 字符且不含已知凭证）。不转发 Cookie、Location 或认证头。错误正文仅读取最多 8 KiB、等待最多 2 秒，只提取 JSON `error.message`，脱敏已知凭证、Bearer、常见密钥格式后最多返回 1000 字符；非 JSON、超限或读取异常使用通用错误。不返回请求正文。转发层不自动重试，已开始的流式响应失败仍断开连接，不重放。

例如 `503 auth_unavailable` 加 `Retry-After: 42` 应保留建议等待时间和脱敏诊断；HTML 错误页不能原样传出。`test/codex-relay.test.mjs` 验证状态码、退避头、追踪头、脱敏、超限回退及不重试。

开发执行失败并成功保存用户通知后，Rig 唤醒主 Agent 核查已落盘改动、实际进程和健康状态，再判断等待、修复或重新派发；不要求存在 `followUp`。原 `followUp` 仅作为未完成的背景，不直接执行成功后动作。停止任务及 Rig 关闭期间不触发这条恢复接力；恢复再次失败时应汇报阻断，不能无限重派。该机制不保证模型上游恢复，也不自动撤销项目改动。

### 恢复本地会话

- `rig resume [会话编号] [--tui]`：从当前工作区的本地会话列表选择，或直接按编号打开。列表不包含企微会话。
- `rig new [--tui]`：开始独立会话，不覆盖旧会话。会话在取得 Agent 线程绑定后进入列表。
- 打开时通过 Codex 原生 `thread/turns/list` 接口分页读取最近最多 100 轮用户消息和助手回复（不在 Rig 中另存聊天记录），并读取 Rig 子任务结果，不重新执行任务或发送企微消息。旧的非终态任务显示「状态未确认」。TUI 可用 `/resume` 搜索并切换本地会话，活动任务期间不可切换。暂不提供子任务续跑。

### GitLab HTTP 凭证持久化

在交互终端录入一次（URL 必须与 Git 远端一致，不含用户名或 Token）：

```sh
rig git credential configure --workspace my-workspace http://gitlab.example/group/repo.git
rig git credential status --workspace my-workspace
```

多工作区复用时，用 `configure --global <project-url>` 保存一次，再对每个获授权的工作区运行 `inherit --workspace <name> <project-url>`。同项目的工作区凭证优先；重复 configure 即轮换。`remove` 删除凭证文件；取消继承请先停止沙盒，再运行 `uninherit --workspace <name> <project-url>` 并重建。已有容器首次接入或挂载集合变化时也需要重建。

凭证以受权限保护的明文文件保存在 `RIG_HOME/git-credentials`，请保留该目录并限制备份访问。宿主 `code_clone` 和沙盒 Git 共用这份配置；任意宿主 Shell 不自动接入。被授权的沙盒进程可读取已挂载的凭证，HTTP 本身不加密，仅对可信沙盒、可信内网或加密隧道使用。Token 已泄露时应在 GitLab 侧撤销。

## Interactive sandbox shell

`rig workspace shell [name]` opens an independent interactive shell in the running development container, starting at `/workspace`. It does not require a working Codex/Claude authentication and does not start application services. The container's configured non-root user, HOME and authorized Git credential mounts are retained. Shell input/output is not sent to an Agent or written to Rig conversation logs.

```bash
rig workspace shell workspaceoffline2
rig workspace shell workspaceoffline2 --start
rig workspace shell workspaceoffline2 --shell /bin/sh
```

Without `--start`, a stopped/missing container produces an actionable error. `--start` uses the existing preparation flow; it never automatically removes/recreates an existing mismatched container. Both stdin and stdout must be TTYs. `exit` returns to the caller; the shell exit code is preserved.

In `rig start --tui`, click the top **沙盒终端** tab or press **Ctrl+T** from chat. **Ctrl+]** returns to chat without terminating the shell; chat draft is retained. While the terminal is focused, Ctrl+C/Ctrl+K/Ctrl+Q belong to the shell, not Rig. Paste is text, never a chat submission. Shift+PgUp/PgDn browses terminal scrollback. Return to chat and use Ctrl+K → **关闭沙盒终端会话** to close it. An exited session can be reopened with Enter. Each workspace has its own terminal, bound to the original container ID; rebuilding a container does not silently reconnect or replay commands.

The embedded view uses optional `node-pty`; if unavailable, ordinary chat and native `workspace shell` remain available. Mouse reporting inside terminal applications is not supported in this first version. Rig shutdown closes its embedded sessions; explicitly detached processes are not covered by session cleanup.

## Stop a local TUI reply and retrieve input

In the chat page, **Esc** or **Ctrl+C without a selection** requests cancellation of the current local main-Agent turn. Esc first closes an open command palette or clears a selection; Ctrl+C copies an existing selection. Cancellation targets the current workspace and local conversation, not channel replies or already accepted background development tasks. In the sandbox terminal tab, Ctrl+C still belongs to the Shell.

The UI distinguishes "正在停止" from confirmed cancellation. Codex waits for a provider terminal event; if acknowledgement times out, Rig isolates the connection and reports "停止未确认" rather than claiming success. Partial reply text remains visible. Commands and tool side effects that already ran are not rolled back.

Use **Ctrl+K → 取回最近消息并编辑** to restore the most recent local input and its attachments to an empty draft. An active/queued target is cancelled first. Existing draft/attachments are never overwritten, and restored input is never automatically sent. Original messages and model context remain; this is retrieve-to-edit, not message recall or conversation rollback. Input history is in-memory and bounded to 30 entries and 30 MiB of binary attachments; entries beyond the attachment budget cannot be completely retrieved. Up/Down retains multiline caret movement.

### Resume command feedback and legacy bindings

Both Console and TUI recognize `/resume [session-id]` locally; it is never sent to the model. TUI `/resume` opens a picker. Console `/resume` lists IDs; enter `/resume <session-id>` to select. Selecting the current session reports that it is already active rather than silently doing nothing. History loading, active work, drafts/attachments and unknown IDs produce explicit feedback.

Picker labels distinguish **Codex: supports history display** from **Claude: context continuation only, no history display**. Repeated `rig start` uses the `local` slot; use `rig new` for separate sessions. Resume is not a complete chat-history browser.

An old `session.json` appears as `legacy` only if its provider/thread is not already represented by a local binding. It is labeled as a shared legacy binding that may contain channel context. Explicitly selecting it copies the binding into a new local UUID file; the original file and existing local bindings are not overwritten. Malformed or unsupported bindings are omitted; ordinary filesystem permission errors are reported. No migration occurs just by listing sessions.

## Preview mode observation

Application registration accepts optional `status`, an argv array executed read-only inside the running development container (same validated application cwd). For example: `"status":["bash","/workspace/dev-tools/app/runtime.sh","status","--json"]`. The command must complete within four seconds and output only a JSON object (maximum 64 KiB):

```json
{"version":1,"mode":"dev","state":"running","healthy":true}
```

`mode`: `dev`, `preview`, or null. `state`: `running`, `stopped`, `switching`, `failed`, or `unknown`. `healthy`: boolean or null. During a switch, optional `targetMode` is `dev` or `preview`. Report observed processes and the last successful mode, not merely the desired mode. A failed query never implies dev.

The TUI sidebar displays preview mode and application state independently. It refreshes at startup, workspace switches, completed application operations/tasks, and every 15 seconds; concurrent queries for a workspace are merged. Failed queries retain the last observed mode marked as previous, with state unconfirmed. Legacy registrations without `status` display "未接入状态查询". `/status` and `rig workspace status` use the same query and formatter. No framework-specific command or mode-file path is hardcoded in Rig; old applications require their project script and registration to be updated before modes can be observed.

### 预览模式记录（只读展示）

Rig 优先读取源码根目录 `.rig/preview-mode.json`（容器内 `/workspace/.rig/preview-mode.json`），不要求项目配置 `app.status`：

```json
{"version":1,"mode":"dev","updatedAt":"2026-12-09T12:00:00Z"}
```

该文件表示**最后成功启用的模式**，不是进程存活或健康证明。由项目启动/切换入口在健康检查通过后通过临时文件和 rename 原子提交；Agent 负责接入和使用入口，不在操作完成后手工伪造状态。首次无记录启动默认 dev，之后沿用已选模式；失败不得提交目标模式，停止保留记录。文件应加入本地忽略规则。Rig 不写入该文件；旧项目无记录显示“未确认”，需 Agent 核查并接入入口后自然生成。已有 `app.status` 继续用于可选的实时健康查询，模式与健康分开显示。

### 子任务追踪

TUI 在输入框上方显示当前工作区子任务的阶段、运行耗时和最近事件时间。对话中的任务卡片展示角色、提供方、任务编号及最近活动，点击标题或按 F2 展开；Ctrl+K 命令面板也提供“查看当前子任务详情”和“停止当前子任务（不停止主对话）”。停止操作需确认，且绑定任务编号，不能误停后来替换的任务。Esc 仍只停止当前主对话回合。

“最近活动”表示最后观察到的事件，不保证该命令仍在运行。心跳不再重复将旧命令描述为当前执行。执行器结束不等于任务已验收；重启后的历史非终态仍显示未确认，不自动重跑。

有子任务时，输入框上方自动展示最多三行任务。光标在输入第一行时按 ↑ 进入任务区，↑↓ 选择，Enter/→ 查看详情；选中最后一项按 ↓ 返回输入框。详情中 ↑↓ 或 PgUp/PgDn 滚动，Esc/← 返回内嵌任务区，再按 Esc 返回输入框。任务区输入文字或粘贴会回到草稿；查看不停止任务、不改变已有草稿。F3 不再绑定。详情包含任务要求、最近活动、最近最多 12,000 字符执行输出和最终结果；并非完整原生终端，也不包含隐藏推理。列表限本次 Rig 运行中已观察到的任务，不自动续接旧进程。

子任务详情右侧在内容超出页面时显示滚动条：支持鼠标滚轮、点击轨道翻页和拖动滑块定位；键盘保留 ↑↓、PgUp/PgDn，并支持 Home/End 到顶部/底部。窗口缩放后自动收敛滚动位置，Esc 返回原任务区。

### 子任务执行总时限

`rig config task-timeout 120` 将后续新任务的总时限设为 120 分钟（范围 1–1440 分钟；默认不限制 Rig 总时长，设为 `0` 或 `clear` 恢复不限制；修改配置后重启 Rig）。派发回执明确显示时限，执行开始后计时，详情显示截止时间。剩余 20% 时间或最多 5 分钟时提醒一次，不因持续输出自动续时。

到期独立标记 `timed_out`，用户/宿主取消标记 `cancelled`，不再统一显示 `Agent aborted`。超时不自动重派或执行成功接力，已收到的结果与后端会话 ID 尽力保留在任务记录中；仅保存会话 ID 不代表恢复已验证，本版不提供自动续跑。命令级超时由执行 Agent 与其工具管理，本次没有增设无活动强制中断或费用预算。

默认不限制时不创建任务总时限计时器，仅保留活动提示、人工停止及后端/工具本身的限制；并不代表自动重试或保证永不失败。已显式配置的时限保持有效，可用 `rig config task-timeout clear` 清除。正在运行的进程和任务不热更新时限。

### 对话宽度和侧栏

对话正文随终端及左侧可用区域重新折行，不再限制为 104 列。右侧信息栏默认 28 列，鼠标按住对话区与侧栏之间的竖分隔线左右拖动即可调整（22–60 列，并保留至少 48 列对话空间）。宽度选择在本次 TUI 会话内保留，终端小于原有侧栏显示阈值时自动隐藏；放大后恢复。关闭鼠标操作时不能拖动，可通过命令面板隐藏侧栏。

### Codex 原生模型切换（第一版）

主 Agent 为 Codex 时，TUI 输入 `/model`（或 Ctrl+K → 切换模型）从当前宿主 Codex 的原生 `model/list` 选择；Console 使用 `/model <原生模型ID>`，`/model default` 表示下轮不发送模型覆盖参数。选择不写 Rig 或 Codex 配置文件，只作用于当前进程、工作区及本地主会话，底栏标为“下轮请求”，不是模型可用性确认。主回合运行时不能切换，子任务继续运行不受影响。切换后原线程续接失败会报错，不静默新建线程。Codex 默认模型的具体选择及线程模型持久化由后端决定，本版不承诺重启后保留面板选择。

子任务可由主 Agent 在 `dispatch` 中传 `modelId` 指定所选 Agent（Codex / Claude Code）的原生模型，无需登记别名；与旧 `model` 别名参数互斥。默认路径保留已有配置兼容，未配置时跟随容器 Codex 自身设置；主会话切换不自动传递给子任务。宿主模型列表不证明容器可用，容器网关固定模型等授权限制继续生效。已有 Rig 角色/默认模型配置仍兼容；当前会话主动选择优先于它们。不替换运行中的子任务、不自动跨提供方迁移。


### Claude Code 原生模型切换

`/model` 按当前主 Agent 提供方路由。Claude Code 使用 `/model <原生别名或完整模型名>`（例如 `/model sonnet`），通过原生 `--model` 参数在下轮生效；`/model default` 不发送模型覆盖参数，交回 CLI 默认策略（含后端自身会话策略）。Console 裸 `/model` 显示用法；TUI 则打开 Agent / 模型弹框，不维护或假造 Claude 可用模型列表。名称由 Claude 验证，选择不写配置，仅作用于当前进程、工作区及本地主会话。切换使用原生 `--resume` 续接原会话，失败如实报错，不静默新建会话。底栏先显示“下轮请求”，后按初始化事件报告的模型更新；不代表已验证上游实际路由。主回合执行中禁止切换；主会话选择不自动传递给子任务。

### 子任务模型显示

子任务列表、详情和主会话底栏统一以 `codex 模型名` / `Claude Code 模型名` 显示 Agent 产品名称与模型。子任务优先展示原生事件报告的模型，并随任务记录保存；只知道请求模型时标注 `（请求，未报告）`，没有报告也没有显式请求时显示 `未报告`。详情另列请求模型（未指定则为 `CLI 默认`）。Claude 从初始化事件读取，Codex CLI 仅在原生 `thread.started` 提供模型字段时读取；不根据默认配置猜测实际模型，也不额外发起模型调用。后端报告不等于验证网关实际路由的底层模型。旧任务没有记录的模型不会追溯补造。

### TUI Agent / 模型选择弹框

TUI 输入 `/model` 打开模型配置：当前主会话、主 Agent 默认、子 Agent 默认。选择 Agent 后，可按 Rig 别名或模型家族浏览，直接输入筛选，↑↓ 选择、Enter 确认、Esc 返回。不做推荐排序。Codex 列表来自宿主，不能证明容器网关支持所选模型；也可手输名称。主、子默认保存于 `$RIG_HOME/config.json`（未设置 RIG_HOME 时使用 `~/.war-rig/config.json`）的 `lanes`。子默认仅影响新派发，单次模型指定和已有角色绑定优先；显示的 Agent 列表也不代表当前沙盒已验证可用，派发时仍会核验。

同 Agent 切模型沿用原会话；跨 Agent 最终确认后进入新的独立原生会话，不复制聊天记录、不迁移上下文，原会话绑定保留，可用 `/resume` 返回。切回另一 Agent 同样创建独立会话，而不是隐式恢复。聊天区域保留的旧内容只是历史展示，不表示新 Agent 能访问；切换通知会明确标注边界。仅影响当前工作区的本地主对话，不修改全局默认或渠道 Agent。跨 Agent 需要等待任务及操作结束，并清空草稿/附件；主回合执行中不能确认模型切换。Console 的 `/model <名称|default>` 行为保留。

`/model` 最终确认后立即记住当前工作区的本地主对话 Agent、请求模型和会话编号，普通 `rig start` 会读取；不影响渠道或子任务。显式恢复会话以其绑定为准。CLI 默认表示不传模型覆盖；弹框的“恢复 Rig 默认”或 `/model reset` 则清除本地覆盖。取消不保存，后端报告的模型不会改写偏好。

### 主 Agent 的架构协调职责

主 Agent 可在用户授权内确定模块边界、接口契约、实施顺序和验收标准，并将这些决定交给子 Agent 落实。修改、构建、测试以及容器内实时排查仍由子 Agent 执行。涉及扩大授权、破坏性迁移或改变公开契约时，不自行扩大范围。

本地普通回合会收到已登记项目的宿主源码路径。`<工作区>/code` 与子 Agent 的 `/workspace` 是同一份文件；主 Agent 通过宿主路径读取，不访问容器内部未挂载的文件。本地 Claude 开放 `Read/Glob/Grep`，不开放 Bash、Write 或 Edit；Codex 保持原有只读配置。其他目录能否读取取决于进程权限和执行器策略。远程 Claude 不新增文件工具；远程 Codex 沿用原配置，角色提示不构成文件系统隔离。部署时不要用可读敏感凭证的身份作为不受信任渠道的读取边界。

可选 `sourceAccess` 为两个主 Agent 后端提供同一个 `read_source` 入口。例如：

```json
{
  "sourceAccess": {
    "localOperator": "owner",
    "bindings": [{ "channelId": "wecom", "sender": "<已绑定的企微用户>", "operator": "owner" }],
    "grants": [{ "operator": "owner", "workspace": "demo", "roots": ["/srv/demo/code"] }]
  }
}
```

此工具只读已知绝对路径的 UTF-8 文件（64 KiB 上限，依赖 Linux `/proc`）。只授权不含私密资料的目录。启用后，普通 Claude 回合不再开放原生文件工具；Codex 使用 CLI 路径，但仍保留执行器自身的只读权限。`sourceAccess` 只约束 `read_source`，不是 Codex 宿主文件系统隔离。未配置时沿用旧行为；任务归属不变。

容器内 Codex 模型响应较慢时，可在 Rig 配置中设置 `"workspaceCodexProbeSeconds": { "workspaceoffline2": 120 }`（默认 60 秒，限制在 10–300 秒）。它只调整模型探测预算，不调整任务执行总时限。非工具核验中，如果 Codex 探测超时且同一容器、同一可识别配置在 15 分钟内实际验证成功过，可以暂时沿用成功记录；认证失败不会沿用，超时也不会刷新成功时间。旧记录没有成功时间时不能用于此降级。

### TUI 子任务操作

输入 `/tasks`（或在命令菜单选择“子任务列表”），使用方向键选择任务，Enter 查看详情。
在详情中再次按 Enter 打开操作菜单，可发送补充消息、撤回尚未处理的消息、停止或强制停止任务。
Esc 从详情返回列表，再返回主对话；查看任务不会改变主对话草稿的接收目标。

补充消息按队列在当前执行回合结束后处理，暂停任务的消息在恢复后处理。
“回合已结束”表示执行器返回，不代表业务验收完成。停止保留已经写入的文件。
若容器进程退出无法确认，任务显示“停止未确认”，同工作区或共享源码目录的新任务暂停受理，需在任务操作中强制停止。
任务执行使用容器中的 `setsid`、`awk`、`sed` 和 `/bin/kill` 控制独立进程组；自行脱离进程组的后台服务不在该保证内。

补充消息受理与撤回会等待任务记录落盘。排队或暂停期间追加的要求会在下一次执行开始前加入提示；
处理中暂停的消息会回到队列。详情页底部显示操作反馈，操作菜单也提供暂停、恢复和分叉。
恢复历史会显示保留的补充消息及状态，不自动重跑历史任务。每次恢复使用独立执行标识，旧轮事件不会覆盖新轮状态。
