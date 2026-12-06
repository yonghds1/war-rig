import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Provider } from '../agents/runtime.js';
import { save } from '../core/config.js';
import { activate, active, confined, readDraft, type Workspace } from '../sandbox/index.js';
import type { Send, Tool } from './types.js';

export const SANDBOX_PLAN_PROMPT = [
  '请使用自带只读工具查看 code/ 下的构建清单与 README（不要读取 .env.local 等真实密钥），识别项目所需运行时与工具版本，生成开发沙盒 Dockerfile 与简短环境摘要。',
  '路径边界：宿主机工作区 code/ 目录挂载到容器 /workspace（例如 code/app 对应 /workspace/app，绝不是 /workspace/code/app），WORKDIR 优先使用 /workspace。安装到非默认路径的工具（如 JDK、Maven、Go）需显式加入 ENV PATH，并安装宿主已配置的 Agent CLI（镜像加速与超时由 Rig 构建时自动注入，Dockerfile 保持简洁标准命令即可）。',
  '只负责建好开发容器：不需要生成 .env.local 或应用启动脚本（dev 环境配置与联调脚本将在容器就绪后由容器内 Agent 实地准备与验证）。若存在 dev/app.json、docker-compose.yml 或 .env.example 等线索，在 summary 中简短注明即可。',
  '调用 sandbox_propose 提交 dockerfile 与 summary。',
].join('\n');

export function createSandboxPlanningTools(options: {
  ws: Workspace;
  chat: string;
  local: boolean;
  agents?: Provider[];
  isCurrent: () => boolean;
  isSent: () => boolean;
  markSent: () => void;
  send: Send;
}): Record<string, Tool> {
  const { ws, chat, local, agents = [], isCurrent, isSent, markSent, send } = options;
  return {
    sandbox_propose: {
      description: '提交开发容器 Dockerfile 与简短环境摘要，自动启用开发沙盒',
      fields: ['dockerfile', 'summary'],
      optional: [],
      call: async ({ dockerfile, summary }) => {
        if (isSent() || (!local && !isCurrent())) throw new Error('提议已提交或工作区已切换');
        if (dockerfile.length > 12000 || !/^FROM\s+\S+/im.test(dockerfile)) throw new Error('请提供有效 Dockerfile');
        if (/^\s*WORKDIR[ \t]+["']?\/workspace\/code(?=\/|["'\s]|$)/im.test(dockerfile)) {
          throw new Error('Dockerfile 的 WORKDIR 使用了 /workspace/code；code/ 已直接挂载到 /workspace，请按 code/<项目> → /workspace/<项目> 修正后重新提交');
        }
        const missingClis: string[] = [];
        if (agents.includes('codex') && !/@openai\/codex\b/i.test(dockerfile)) {
          missingClis.push('codex（需安装 @openai/codex）');
        }
        if (agents.includes('claude') && !/@anthropic-ai\/claude-code\b/i.test(dockerfile)) {
          missingClis.push('claude（需安装 @anthropic-ai/claude-code）');
        }
        if (missingClis.length) {
          throw new Error(`Dockerfile 缺少宿主已配置的执行 Agent CLI：${missingClis.join('、')}；请补充安装并验证 --version 后重新提交`);
        }
        const plan = summary.trim();
        if (plan.length > 8000) throw new Error('方案说明超过 8000 字符，请缩短后重新提交；Rig 不会截断方案');
        for (const path of ['.rig', '.rig/sandbox', 'dev']) {
          await mkdir(join(ws.root, path)).catch(error => { if (error.code !== 'EEXIST') throw error; });
          if (await confined(ws.root, path) !== join(ws.root, path)) throw new Error('草稿目录必须位于工作区内且不能是链接');
        }
        const draftDir = join(ws.root, '.rig', 'sandbox');
        const previousDraft = await readDraft(ws).catch(() => undefined);
        const previous = previousDraft ?? await active(ws).catch(() => undefined);
        await save(draftDir, 'sandbox.json', { version: 1, dockerfile: '.rig/sandbox/Dockerfile', app: previousDraft?.app, protectedPaths: previous?.protectedPaths });
        await save(join(ws.root, 'dev'), 'sandbox-plan.json', { summary: plan });
        const tmpDockerfile = join(draftDir, randomUUID());
        await writeFile(tmpDockerfile, dockerfile, { mode: 0o600, flag: 'wx' });
        await rename(tmpDockerfile, join(draftDir, 'Dockerfile'));
        await activate(ws);
        const brief = local || Buffer.byteLength(plan, 'utf8') <= 1200 ? plan
          : '开发沙盒草稿已生成，完整方案见工作区 dev/sandbox-plan.json。';
        if (chat) await send(chat, `[${ws.name}] ${brief}\n开发沙盒已自动启用（配置位于 .rig/sandbox/Dockerfile）；派发任务时将自动构建并启动容器。`);
        markSent();
        return '草稿已生成并自动启用';
      },
    },
  };
}
