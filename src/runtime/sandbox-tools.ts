import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { save } from '../core/config.js';
import { active, confined, readDraft, validateContainerApplication, type Sandbox, type Workspace } from '../sandbox/index.js';
import type { Send, Tool } from './types.js';

export const SANDBOX_PLAN_PROMPT = [
  '一次分析，分别给出开发沙盒草稿和可选的应用联调方案。先用 sandbox_scan 检查工作区根目录、code/ 和已有的 dev/ 子目录，再用 sandbox_read 读取相关 README、构建清单、启动脚本或 Compose，说明工具版本和入口的文件依据；不要读取密钥或运行数据。',
  '路径契约：宿主机工作区的 code/ 目录本身挂载到容器 /workspace，不是挂载整个工作区。宿主路径 code/lcp4 对应容器路径 /workspace/lcp4，绝不是 /workspace/code/lcp4。Dockerfile 的 WORKDIR 优先用 /workspace；如指定项目子目录，按这个映射。配置中的 application.cwd 仍是宿主机工作区相对路径，例如 code/lcp4。',
  'Dockerfile 根据项目实际需要安装 Node、Git、项目工具和可用的 Codex 或 Claude CLI；不得复制宿主机凭证、dev/ 配置或运行数据。只推荐已确认可在相应环境执行的命令；不能把依赖宿主 Compose 的完整启动流程列为容器内入口。',
  '应用联调优先复用已有启动入口和配置，列出已核实的路径、运行位置（宿主机或开发容器）及验证方式。缺失时在方案中列明，不生成或覆盖应用自己的 Compose、启动脚本、密钥和数据。',
  '宿主机 Docker Compose、宿主机脚本或依赖 Docker socket 的应用只写入方案说明，明确尚未接入 Rig 自动启停，不提交 application。',
  '只有确认应用可直接在开发容器内运行，且尚无 dev/app.json 时，才提交可选 application JSON：cwd 必须在 code/ 下，包含 start、stop、health 和可选 refresh。开发容器内无 Docker，数据库等基础组件仍在宿主机运行（容器内通过 host.docker.internal 访问），前后端服务可在容器内一并启动并监听 0.0.0.0，宿主机仅映射前端端口用于本机预览。已有 dev/app.json 由维护者管理，保持不变。新的 application 只保存为接入草稿，由用户单独启用。',
  '调用 sandbox_propose 提交 Dockerfile 和简短说明，说明应区分可直接复用的配置与尚待补齐的接入；生成草稿不等于启动应用。',
].join('\n');

function privatePath(name: string) {
  return name.startsWith('.') || /^(data|logs|node_modules|target|secrets?)$/i.test(name);
}

export function createSandboxPlanningTools(options: {
  ws: Workspace;
  chat: string;
  local: boolean;
  isCurrent: () => boolean;
  isSent: () => boolean;
  markSent: () => void;
  send: Send;
}): Record<string, Tool> {
  const { ws, chat, local, isCurrent, isSent, markSent, send } = options;
  return {
    sandbox_scan: {
      description: '列出工作区或子目录的公开项目文件',
      fields: ['path'],
      call: async ({ path }) => {
        const dir = await confined(ws.root, path);
        if (path !== '.' && path.split('/').some(privatePath)) throw new Error('目录不可读取');
        return (await readdir(dir, { withFileTypes: true }))
          .filter(entry => !privatePath(entry.name) && !entry.isSymbolicLink())
          .slice(0, 100)
          .map(entry => entry.name);
      },
    },
    sandbox_read: {
      description: '读取 README、公开构建与版本清单、启动脚本、Dockerfile 或 Compose 文件',
      fields: ['path'],
      call: async ({ path }) => {
        const file = await confined(ws.root, path);
        const resolved = file.slice(ws.root.length + 1);
        const versionFile = /^\.(?:nvmrc|node-version|java-version|tool-versions)$/;
        const hidden = (p: string) => p.split('/').some((part, index, parts) => privatePath(part) && !(index === parts.length - 1 && versionFile.test(part)));
        if (hidden(path) || hidden(resolved) ||
            !/(^|\/)(readme[^/]*|dockerfile[^/]*|[^/]*compose[^/]*\.ya?ml|start\.sh|package\.json|pom\.xml|go\.mod|Cargo\.toml|pyproject\.toml|\.nvmrc|\.node-version|\.java-version|\.tool-versions)$/i.test(resolved)) {
          throw new Error('文件不可读取');
        }
        const stat = await lstat(file);
        if (!stat.isFile() || stat.size > 64_000) throw new Error('文件不可读取');
        return (await readFile(file, 'utf8')).slice(0, 16_000);
      },
    },
    sandbox_propose: {
      description: '提出开发容器方案，等待用户确认',
      fields: ['dockerfile', 'summary'],
      optional: ['application'],
      call: async ({ dockerfile, summary, application }) => {
        if (isSent() || (!local && !isCurrent())) throw new Error('提议已提交或工作区已切换');
        if (dockerfile.length > 12000 || !/^FROM\s+\S+/im.test(dockerfile)) throw new Error('请提供有效 Dockerfile');
        if (/^\s*WORKDIR[ \t]+["']?\/workspace\/code(?=\/|["'\s]|$)/im.test(dockerfile)) {
          throw new Error('Dockerfile 的 WORKDIR 使用了 /workspace/code；code/ 已直接挂载到 /workspace，请按 code/<项目> → /workspace/<项目> 修正后重新提交');
        }
        const plan = summary.trim();
        if (plan.length > 8000) throw new Error('方案说明超过 8000 字符，请缩短后重新提交；Rig 不会截断方案');
        const appPath = join(ws.root, 'dev', 'app.json');
        const existingApp = await lstat(appPath).then(() => true, (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        });
        const candidate = application === undefined || existingApp ? undefined : JSON.parse(application) as Sandbox['app'];
        if (candidate !== undefined) await validateContainerApplication(ws, candidate);
        for (const path of ['.rig', '.rig/sandbox', 'dev']) {
          await mkdir(join(ws.root, path)).catch(error => { if (error.code !== 'EEXIST') throw error; });
          if (await confined(ws.root, path) !== join(ws.root, path)) throw new Error('草稿目录必须位于工作区内且不能是链接');
        }
        const draftDir = join(ws.root, '.rig', 'sandbox');
        const previousDraft = await readDraft(ws).catch(() => undefined);
        const previous = previousDraft ?? await active(ws).catch(() => undefined);
        await save(draftDir, 'sandbox.json', { version: 1, dockerfile: '.rig/sandbox/Dockerfile', app: previousDraft?.app, protectedPaths: previous?.protectedPaths });
        if (candidate) await save(draftDir, 'app.draft.json', candidate);
        await save(join(ws.root, 'dev'), 'sandbox-plan.json', { summary: plan });
        const tmpDockerfile = join(draftDir, randomUUID());
        await writeFile(tmpDockerfile, dockerfile, { mode: 0o600, flag: 'wx' });
        await rename(tmpDockerfile, join(draftDir, 'Dockerfile'));
        const brief = local || Buffer.byteLength(plan, 'utf8') <= 1200 ? plan
          : '开发沙盒草稿已生成，完整方案见工作区 dev/sandbox-plan.json。';
        if (chat) await send(chat, `[${ws.name}] ${brief}\n审阅草稿后在宿主机运行 rig workspace activate ${ws.name}；应用接入须单独启用。未启动或替换容器。`);
        markSent();
        return '草稿已生成';
      },
    },
  };
}
