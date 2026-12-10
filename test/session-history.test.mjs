import assert from 'node:assert/strict';
import test from 'node:test';
import { codexHistoryPage } from '../dist/agents/session-history.js';
import { recentSessionHistory } from '../dist/host/session-history.js';

test('Codex history preserves roles/order, interrupted replies and full text without exposing host envelope', () => {
  const text = 'long'.repeat(4000);
  const page = codexHistoryPage({ data: [
    { status: 'interrupted', items: [{ type: 'userMessage', content: [{ type: 'text', text: '你是工作区 demo 的协调者 instructions。用户或运行事件如下：\nactual input' }, { type: 'localImage', path: '/private/image.png' }] }, { type: 'agentMessage', text }] },
    { items: [{ type: 'userMessage', content: [{ type: 'text', text: 'first' }] }, { type: 'agentMessage', text: 'hidden', phase: 'commentary' }, { type: 'reasoning', text: 'private' }, { type: 'agentMessage', text: 'answer' }] },
  ], nextCursor: 'older' });
  assert.deepEqual(page, { messages: [
    { role: 'user', text: 'first' }, { role: 'assistant', text: 'answer' },
    { role: 'user', text: 'actual input\n[历史图片]' }, { role: 'assistant', text, state: 'interrupted' },
  ], nextCursor: 'older' });
  assert.throws(() => codexHistoryPage({}), /历史轮次/);
  assert.deepEqual(codexHistoryPage({ data: [], nextCursor: null }), { messages: [] });
});

test('history follows native cursors, prepends older pages and never persists or resumes threads', async () => {
  const cursors = [];
  const result = await recentSessionHistory(async cursor => {
    cursors.push(cursor);
    return cursor ? { messages: [{ role: 'user', text: 'old' }] } : { messages: [{ role: 'assistant', text: 'new' }], nextCursor: 'next' };
  }, () => false);
  assert.deepEqual(cursors, [undefined, 'next']);
  assert.deepEqual(result.messages.map(m => m.text), ['old', 'new']);
  await assert.rejects(recentSessionHistory(async () => ({ messages: [], nextCursor: 'repeat' }), () => false), /重复/);
  let calls = 0;
  const limited = await recentSessionHistory(async () => ({ messages: [], nextCursor: String(++calls) }), () => false);
  assert.equal(calls, 5);
  assert.equal(limited.nextCursor, '5');
  assert.deepEqual(await recentSessionHistory(() => { throw Error('must not read'); }, () => true), { messages: [] });
});
