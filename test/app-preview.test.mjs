import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { APP_PREVIEW_POLICY } from '../dist/runtime/app-preview.js';

test('preview policy defaults to dev and delegates mutually exclusive switching safely', () => {
  for (const contract of ['首次准备默认 dev', '普通启动/重启不得重置', '相同的对外容器端口',
    '持久记录最后成功模式', '互斥锁', '健康检查通过才提交模式记录', '尝试恢复原模式',
    '使用 dispatch', '不得绕过并发门禁', '不得假称已有切换能力', '生产数据库']) {
    assert.ok(APP_PREVIEW_POLICY.includes(contract), contract);
  }
});

test('main coordinator and dispatched agents both receive the preview contract', async () => {
  const runtime = await readFile(new URL('../src/runtime/runtime.ts', import.meta.url), 'utf8');
  assert.match(runtime, /const taskPrompt = .*\$\{APP_PREVIEW_POLICY\}/);
  assert.match(runtime, /const promptText = .*\$\{APP_PREVIEW_POLICY\}/);
});

test('failed executions wake the coordinator without requiring success followUp', async () => {
  const runtime = await readFile(new URL('../src/runtime/runtime.ts', import.meta.url), 'utf8');
  assert.match(runtime, /if \(outcome === 'failed' && !this\.closing\) \{\s*notifications\.push\(this\.enqueue/);
  assert.ok(runtime.includes('未验收前不得按成功路径执行'));
  assert.ok(runtime.includes('不得无限接力重派'));
});
