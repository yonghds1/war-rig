import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TurnReply } from '../dist/runtime/reply.js';

const ctx = (chat = 'chat') => ({ id: 'r1', workspace: 'demo', chat });

function sink(overrides = {}) {
  const events = [];
  const finals = [];
  const aborts = [];
  let creates = 0;
  const capability = { createSession() {
    creates++;
    return { publish: event => events.push(event), complete: async snapshot => { finals.push(snapshot); }, abort: async reason => { aborts.push(reason); }, ...overrides };
  } };
  return { capability, events, finals, aborts, get creates() { return creates; } };
}

test('回复事件同时携带 delta 与完整快照，终态以最终回答为准', async () => {
  const channel = sink();
  const reply = new TurnReply(channel.capability, undefined, ctx());
  reply.delta('你好');
  reply.delta('，世界');
  assert.equal(await reply.complete('最终回答'), true);
  reply.delta('已关闭');
  await reply.abort();
  assert.equal(channel.creates, 1);
  assert.deepEqual(channel.events, [
    { type: 'text_delta', delta: '你好', text: '你好', revision: 1 },
    { type: 'text_delta', delta: '，世界', text: '你好，世界', revision: 2 },
  ]);
  assert.deepEqual(channel.finals, [{ text: '最终回答', revision: 3 }]);
  assert.deepEqual(channel.aborts, []);
});

test('同一套事件支持追加型、覆盖型和仅最终发送的插件', async () => {
  for (const mode of ['append', 'replace', 'buffered']) {
    let visible = '';
    let delivered = '';
    const capability = { createSession: () => ({
      publish(event) {
        if (mode === 'append') visible += event.delta;
        if (mode === 'replace') visible = event.text;
      },
      async complete(snapshot) { delivered = snapshot.text; },
      async abort() {},
    }) };
    const reply = new TurnReply(capability, undefined, ctx('arbitrary-channel'));
    reply.delta('第一段');
    reply.delta('第二段');
    assert.equal(visible, mode === 'buffered' ? '' : '第一段第二段');
    assert.equal(await reply.complete('修订后的最终正文'), true);
    assert.equal(delivered, '修订后的最终正文');
  }
});

test('无 delta 仍可完成回复，空回复不会创建渠道会话', async () => {
  const channel = sink();
  assert.equal(await new TurnReply(channel.capability, undefined, ctx()).complete('一次性回答'), true);
  assert.equal(channel.creates, 1);
  assert.equal(channel.finals[0].text, '一次性回答');
  const empty = sink();
  assert.equal(await new TurnReply(empty.capability, undefined, ctx()).complete(''), true);
  assert.equal(empty.creates, 0);
});

test('插件创建、publish、complete 失败均退回普通发送而不破坏模型执行', async () => {
  for (const operation of ['createSession', 'publish', 'complete']) {
    const channel = sink({ [operation]: () => { throw new Error(operation); } });
    if (operation === 'createSession') channel.capability.createSession = () => { throw new Error(operation); };
    const reply = new TurnReply(channel.capability, undefined, ctx());
    assert.doesNotThrow(() => reply.delta('部分'));
    assert.equal(await reply.complete('完整'), false, operation);
    if (operation !== 'createSession') assert.equal(channel.aborts.length, 1, operation);
  }
});

test('插件 abort 同步抛错或异步拒绝均不阻断完整回答降级', async () => {
  for (const abort of [() => { throw new Error('同步清理失败'); }, async () => { throw new Error('异步清理失败'); }]) {
    const channel = sink({ complete: () => { throw new Error('投递失败'); }, abort });
    const reply = new TurnReply(channel.capability, undefined, ctx());
    reply.delta('部分');
    assert.equal(await reply.complete('完整'), false);
    const cancelled = new TurnReply(sink({ abort }).capability, undefined, ctx());
    cancelled.delta('部分');
    await assert.doesNotReject(cancelled.abort('取消'));
  }
});

test('流式增量与最终回复保留同一工作区标签', async () => {
  const channel = sink();
  const reply = new TurnReply(channel.capability, undefined, ctx(), '[workspace] ');
  reply.delta('第一段');
  reply.delta('第二段');
  assert.equal(await reply.complete('第一段第二段'), true);
  assert.equal(channel.events[0].delta, '[workspace] 第一段');
  assert.equal(channel.events[1].delta, '第二段');
  assert.equal(channel.events.at(-1).text, '[workspace] 第一段第二段');
  assert.equal(channel.finals[0].text, '[workspace] 第一段第二段');
});

test('中断会话只清理一次，不再发布或完成回复', async () => {
  const channel = sink();
  const reply = new TurnReply(channel.capability, undefined, ctx());
  reply.delta('部分');
  await reply.abort('取消');
  await reply.abort('重复');
  reply.delta('多余');
  assert.equal(await reply.complete('不应发送'), false);
  assert.deepEqual(channel.aborts, ['取消']);
  assert.equal(channel.finals.length, 0);
  assert.equal(channel.events.length, 1);
});

test('同一聊天的不同消息各自持有回复会话，不会串流', async () => {
  const first = sink();
  const second = sink();
  const a = new TurnReply(first.capability, undefined, ctx('same-chat'));
  const b = new TurnReply(second.capability, undefined, ctx('same-chat'));
  a.delta('A');
  b.delta('B');
  a.delta('1');
  await b.complete('B2');
  await a.complete('A1');
  assert.equal(first.events.at(-1).text, 'A1');
  assert.equal(second.events.at(-1).text, 'B');
  assert.equal(first.finals[0].text, 'A1');
  assert.equal(second.finals[0].text, 'B2');
});

test('终端补齐后缀不重复输出，正文修订则保留完整回复兜底', async () => {
  const events = [];
  const live = event => { events.push(event); return true; };
  const reply = new TurnReply(undefined, live, ctx('local'));
  reply.delta('前缀');
  assert.equal(await reply.complete('前缀后缀'), true);
  assert.deepEqual(events.map(event => [event.type, event.delta ?? event.text]), [['delta', '前缀'], ['complete', '前缀后缀']]);
  assert.equal(reply.finalText, '前缀后缀');
  const revised = new TurnReply(undefined, undefined, ctx('local'));
  revised.delta('旧内容');
  assert.equal(await revised.complete('新内容'), false);
});

test('渠道来源的回复也向展示端发布增量，并提供渠道与工作区上下文', async () => {
  const channel = sink();
  const shown = [];
  const observe = event => { shown.push(event); return true; };
  const reply = new TurnReply(channel.capability, observe, { id: 'r2', workspace: 'demo', chat: 'wecom-chat', channelId: 'wecom' });
  reply.delta('第一段');
  reply.delta('第二段');
  assert.equal(await reply.complete('第一段第二段修订'), true);
  assert.deepEqual(shown.map(event => [event.type, event.channelId, event.workspace]), [
    ['delta', 'wecom', 'demo'],
    ['delta', 'wecom', 'demo'],
    ['complete', 'wecom', 'demo'],
  ]);
  assert.equal(shown.at(-1).text, '第一段第二段修订');
  assert.equal(reply.finalText, '第一段第二段修订');
});

test('Runtime 将回复能力绑定本轮用户消息，不传给后台接力或 Agent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rig-reply-runtime-'));
  const before = { ...process.env };
  process.env.RIG_HOME = join(root, 'state');
  process.env.PATH = `${root}:${before.PATH}`;
  delete process.env.RIG_DISABLE_APP_SERVER;
  await writeFile(join(root, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await mkdir(join(root, 'code'));
  const { Runtime } = await import('../dist/runtime/index.js');
  const { CodexAppServerSession } = await import('../dist/agents/codex-app-server.js');
  const originalReady = CodexAppServerSession.prototype.ensureReady;
  const originalRun = CodexAppServerSession.prototype.runTurn;
  const originalClose = CodexAppServerSession.prototype.close;
  let mode = 'normal';
  CodexAppServerSession.prototype.ensureReady = async () => 'thread';
  CodexAppServerSession.prototype.close = () => {};
  CodexAppServerSession.prototype.runTurn = async function(options) {
    assert.doesNotMatch(options.prompt, /SECRET_REPLY_CONTEXT/);
    if (mode !== 'no-delta') options.onTextDelta?.('部分');
    if (mode === 'error') throw new Error('模拟模型失败');
    if (mode === 'report') {
      const rpcArgs = JSON.parse(this.config.options.find(value => value.startsWith('mcp_servers.rig.args=')).split('=', 2)[1]);
      const { url, token } = JSON.parse(await readFile(rpcArgs.at(-1), 'utf8'));
      const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'report', arguments: { message: '工具汇报' } } }) });
      assert.equal((await response.json()).error, undefined);
      options.onTextDelta?.('不应再输出');
    }
    return { threadId: 'thread', reply: '完整回答' };
  };
  const notifications = [];
  const runtime = new Runtime({ current: 'demo', main: 'codex', agents: [], workspaces: { demo: root } }, async (_chat, text) => notifications.push(text));
  let serial = 0;
  const receive = reply => runtime.receive({ id: String(++serial), chat: 'user', text: '你好', ...(reply ? { reply } : {}) });
  try {
    const channel = sink();
    await receive(channel.capability);
    assert.equal(channel.finals[0].text, '[demo] 完整回答');
    assert.equal(notifications.length, 0);
    await receive();
    assert.equal(notifications.length, 1);
    const failed = sink({ complete: async () => { throw new Error('发送失败'); } });
    await receive(failed.capability);
    assert.equal(notifications.length, 2);
    assert.match(notifications.at(-1), /完整回答/);
    mode = 'no-delta';
    const buffered = sink();
    await receive(buffered.capability);
    assert.equal(buffered.events.length, 0);
    assert.equal(buffered.finals[0].text, '[demo] 完整回答');
    mode = 'report';
    const reported = sink();
    await receive(reported.capability);
    assert.equal(reported.finals.length, 1);
    assert.equal(reported.finals[0].text, '[demo] 工具汇报');
    assert.equal(reported.events.length, 1);
    assert.equal(notifications.length, 2);
    mode = 'error';
    const aborted = sink();
    await assert.rejects(receive(aborted.capability), /模拟模型失败/);
    assert.equal(aborted.aborts.length, 1);
    assert.equal(aborted.finals.length, 0);
  } finally {
    await runtime.close();
    CodexAppServerSession.prototype.ensureReady = originalReady;
    CodexAppServerSession.prototype.runTurn = originalRun;
    CodexAppServerSession.prototype.close = originalClose;
    process.env = before;
    await rm(root, { recursive: true, force: true });
  }
});
