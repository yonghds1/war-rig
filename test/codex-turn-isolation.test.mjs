import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodexAppServerSession } from '../dist/agents/codex-app-server.js';

test('中断后旧回合和其他线程的迟到事件不会进入下一条回复', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rig-codex-isolation-'));
  await writeFile(join(root, 'codex'), `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const emit = msg => console.log(JSON.stringify(msg));
let seq = 0;
createInterface({ input: process.stdin }).on('line', line => {
 const req = JSON.parse(line);
 if (req.method === 'initialize') emit({ id: req.id, result: {} });
 if (req.method === 'thread/start') emit({ id: req.id, result: { thread: { id: 'thread' } } });
 if (req.method === 'turn/interrupt') { emit({ id: req.id, result: {} }); emit({ method: 'turn/completed', params: { threadId: req.params.threadId, turn: { id: req.params.turnId, status: 'interrupted' } } }); }
 if (req.method !== 'turn/start') return;
 const turnId = 'turn-' + (++seq);
 if (seq === 1) {
  emit({ id: req.id, result: { turn: { id: turnId } } });
  emit({ method: 'item/agentMessage/delta', params: { threadId: 'thread', turnId, delta: '第一轮' } });
  return;
 }
 emit({ method: 'item/agentMessage/delta', params: { threadId: 'thread', turnId: 'turn-1', delta: '旧回合泄漏' } });
 emit({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-1', status: 'completed' } } });
 emit({ method: 'item/agentMessage/delta', params: { threadId: 'other', turnId, delta: '其他线程泄漏' } });
 emit({ method: 'item/agentMessage/delta', params: { threadId: 'thread', turnId, delta: '新回合' } });
 emit({ method: 'item/completed', params: { threadId: 'thread', turnId, item: { type: 'agentMessage', text: '新回合回答' } } });
 emit({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: turnId, status: 'completed' } } });
 emit({ id: req.id, result: { turn: { id: turnId } } });
});
`, { mode: 0o700 });
  const session = new CodexAppServerSession({ cwd: root, options: [], env: { ...process.env, PATH: `${root}:${process.env.PATH}` } });
  try {
    await session.ensureReady();
    const cancellation = new AbortController();
    const first = session.runTurn({ prompt: 'first', signal: cancellation.signal, onTextDelta: () => cancellation.abort() });
    await assert.rejects(first, /Agent aborted/);
    const deltas = [];
    const second = await session.runTurn({ prompt: 'second', signal: AbortSignal.timeout(5000), onTextDelta: delta => deltas.push(delta) });
    assert.deepEqual(deltas, ['新回合']);
    assert.equal(second.reply, '新回合回答');
  } finally {
    session.close();
    await rm(root, { recursive: true, force: true });
  }
});
