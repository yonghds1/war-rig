# War Rig

面向个人开发工作区的 AI 编程调度 CLI。

通过终端或企业微信私聊下达任务，由宿主机上的主 Agent 负责对话、调度和汇报，通过 MCP 将开发工作派发给 Docker 容器中的 Codex 或 Claude Code。

## 能做什么

- **对话与调度**：从终端或企业微信私聊发起任务、查询状态、接收结果。
- **容器开发**：执行 Agent 在开发容器中分析、修改和测试代码，与宿主机共享源码。
- **工作区管理**：登记、切换多个工作区，管理各自的开发环境。
- **角色配置**：内置开发、架构分析、测试、排障和审查角色，支持自定义角色与模型绑定。

## 快速开始

需要 Node.js 18.17+（推荐 20/22 LTS）、Docker，以及宿主机上已配置可用的 Codex 或 Claude Code。当前主要面向 Linux / WSL2。

在本项目目录安装 CLI：

```bash
npm ci
npm run build
npm install -g .
rig --version
```

进入你的开发工作区，初始化主 Agent：

```bash
cd /path/to/workspace
rig init
rig ask '查看当前工作区的执行状态'
```

`rig init` 会登记或复用当前目录作为工作区，可选择 Codex、Claude Code，以及是否绑定企业微信。

要执行开发任务，先生成开发沙盒草稿：

```bash
rig workspace init
```

审阅 `.rig/sandbox/Dockerfile` 和 `.rig/sandbox/sandbox.json`，确认开发镜像包含所需 CLI，且容器具有可用的模型连接与认证，再启用：

```bash
rig workspace activate
rig workspace start
rig start
```

容器内 Agent 验证通过后，即可在终端或已绑定的企业微信私聊中提出开发任务。

## 常用命令

```bash
rig doctor                               # 查看整体接入状态
rig workspace add demo /path/to/workspace # 登记其他工作区
rig workspace use demo                   # 切换工作区
rig workspace status                     # 查看开发环境状态
rig workspace doctor --tools             # 验证容器内 Agent 及工具调用
rig workspace app-start                  # 启动隔离基础设施与应用预览
rig workspace app-stop                   # 停止应用与基础设施（保留沙盒容器）
rig workspace app-clean                  # 停止并清理 dev 基础设施容器/网络/卷
rig workspace restart                    # 重启沙盒容器
rig channel setup                          # 绑定聊天渠道（如企业微信）
rig plugin list                            # 查看内置/外部插件状态
rig role list                            # 查看角色
rig logs --follow                        # 跟踪运行日志
rig --help                               # 查看命令帮助
```

模型网关、沙盒模式、应用服务与角色配置等详见 [使用说明](docs/usage.md)。

## 注意事项

- 工作区的 `code/` 读写挂载到容器 `/workspace`；执行 Agent 的改动会直接反映到宿主机。重要代码请使用版本控制。
- 密钥、个人配置和服务数据应保存在源码挂载范围之外。Docker 隔离不等于可以安全执行任意不可信任务。
- 项目处于早期阶段；实际执行状态保存在进程内，重启不会自动恢复未完成任务。具体环境与渠道仍需实际验证。

## 开发验证

```bash
npm test
```

Docker 集成测试可用 `RIG_DOCKER_TEST=1 npm test` 启用；测试边界与真实 Agent 联调步骤见使用说明。

## 命名灵感

项目命名灵感来自《疯狂的麦克斯：狂暴之路》。Furiosa 是负责对话与调度的主 Agent，谨以此命名致敬。

本项目为独立软件项目，与该影片及其权利方无关联，亦未获其授权或背书。

## 开源协议

本项目采用 [Apache License 2.0](LICENSE)。第三方组件保留其各自的许可证与声明，详见 [NOTICE](NOTICE) 和 [seccomp 配置说明](assets/seccomp/README.md)。
