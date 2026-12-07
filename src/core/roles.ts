import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { home, type Config } from './config.js';
import type { Provider } from '../agents/runtime.js';

export const roles: Record<string, { name: string; prompt: string }> = {
  main: { name: 'Furiosa', prompt: '协调工作区、与用户交流、派发执行并汇报结果。' },
  'sandbox-setup': { name: '沙盒配置器', prompt: '静态分析工作区构建清单，生成开发容器 Dockerfile 与简短环境摘要。' },
  developer: { name: '开发工程师', prompt: '实现需求、修复问题并验证相关改动。' },
  architect: { name: '架构师', prompt: '分析代码架构、模块职责、调用链路与技术方案，仅输出基于源码证据的结论，不修改代码。' },
  tester: { name: '测试工程师', prompt: '复现问题、执行回归并核对验收条件。' },
  troubleshooter: { name: '故障排查工程师', prompt: '定位故障，核对已有工作并报告可验证的结论。' },
  reviewer: { name: '代码审查员', prompt: '检查改动并按严重程度报告风险和验证缺口。' },
};
export const roleId = /^[a-z][a-z0-9-]{0,40}$/;
export const modelAlias = /^[a-z][a-z0-9_-]{0,40}$/;

export async function resolveRoles(root: string) {
  const result = new Map(Object.entries(roles));
  for (const dir of [join(home, 'roles'), join(root, '.rig', 'roles')]) {
    const local = dir === join(root, '.rig', 'roles');
    const files = await readdir(dir, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const file of files) {
      const id = file.name.slice(0, -3);
      if (local && (id === 'main' || id === 'sandbox-setup')) continue;
      if (!file.isFile() || !file.name.endsWith('.md') || !roleId.test(id)) continue;
      const content = (await readFile(join(dir, file.name), 'utf8')).trim().slice(0, 8000);
      if (!content) continue;
      const heading = /^# ([^\n]+)\n/.exec(content);
      result.set(id, { name: heading?.[1].trim() || result.get(id)?.name || id,
        prompt: heading ? content.slice(heading[0].length).trim() : content });
    }
  }
  return result;
}

export function validateModelName(model: string): string {
  const trimmed = model.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('请指定有效的模型名称（不能包含空白/控制字符或以 - 开头）');
  }
  return trimmed;
}

export function modelOptions(config: Config, provider: Provider, alias?: string): string[] {
  if (!alias) return [];
  const models = config.models?.[provider];
  if (!models || !Object.hasOwn(models, alias)) throw new Error(`未登记模型 ${provider}/${alias}`);
  return ['--model', models[alias]];
}

export function resolveDefaultModel(config: Config, provider: Provider): string | undefined {
  const configured = config.defaultModels?.[provider];
  if (!configured) return undefined;
  const models = config.models?.[provider];
  if (models && Object.hasOwn(models, configured)) return models[configured];
  return validateModelName(configured);
}

export function defaultModelOptions(config: Config, provider: Provider): string[] {
  const model = resolveDefaultModel(config, provider);
  return model ? ['--model', model] : [];
}
