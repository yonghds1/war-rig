import assert from 'node:assert/strict';
import test from 'node:test';
import { HostEventBus } from '../dist/host/events.js';
import { TurnTracker, attachmentTag } from '../dist/host/lifecycle.js';
import { parseLine, attachLineInput } from '../dist/input/router.js';
import { HELP_TEXT } from '../dist/host/commands.js';

test('HostEventBus isolates listener failures and supports unsubscribe', () => {
  const bus = new HostEventBus();
  const seen = [];
  const off = bus.subscribe(() => { throw new Error('bad listener'); });
  bus.subscribe(event => seen.push(event.kind));
  bus.emit({ kind: 'progress', text: '构建中' });
  off();
  bus.emit({ kind: 'log', text: 'done' });
  assert.deepEqual(seen, ['progress', 'log']);
});

test('TurnTracker reports idle hints only while a turn is pending', () => {
  const tracker = new TurnTracker();
  assert.equal(tracker.idleHint(Date.now() + 60_000), undefined);
  tracker.beginTurn();
  tracker.markOutput();
  assert.equal(tracker.idleHint(Date.now() + 1_000), undefined);
  const hint = tracker.idleHint(Date.now() + 30_000);
  assert.match(hint, /后台仍在处理中（已耗时 \d+ 秒）/);
  tracker.endTurn();
  assert.equal(tracker.idleHint(Date.now() + 90_000), undefined);
});

test('attachmentTag renders file and image markers with optional color', () => {
  assert.equal(attachmentTag(2), '[图片#2]');
  assert.equal(attachmentTag(1, 'file', 'a.txt'), '[文件#1:a.txt]');
  assert.match(attachmentTag(1, 'image', undefined, true), /^\x1b\[36m\[图片#1\]\x1b\[0m$/);
});

test('parseLine maps commands and rejects empty host commands', () => {
  assert.deepEqual(parseLine('!docker ps'), { kind: 'host-command', command: 'docker ps' });
  assert.deepEqual(parseLine('/status'), { kind: 'status' });
  assert.deepEqual(parseLine('/help'), { kind: 'help' });
  assert.equal(parseLine('!'), undefined);
  assert.equal(parseLine('普通对话'), undefined);
  assert.match(HELP_TEXT, /\/status/);
});

test('attachLineInput batches interactive lines and passes through non-interactive ones', async () => {
  const handlers = [];
  const fake = { on: (_event, cb) => handlers.push(cb) };
  const got = [];
  const loop = attachLineInput(fake, true, line => got.push(line));
  handlers[0]('第一行');
  handlers[0]('第二行');
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.deepEqual(got, ['第一行\n第二行']);
  loop.dispose();
  const raw = [];
  const rawHandlers = [];
  attachLineInput({ on: (_e, cb) => rawHandlers.push(cb) }, false, line => raw.push(line));
  rawHandlers[0]('直接提交');
  assert.deepEqual(raw, ['直接提交']);
});

test('Runtime reports the actual workspace only after a successful switch', async () => {
  const { Runtime } = await import('../dist/runtime/index.js');
  const bus = new HostEventBus();
  const runtime = new Runtime({ current: 'first', agents: [], workspaces: { first: '/first', second: '/second' } },
    async () => {}, () => {}, undefined, undefined, undefined, bus);
  const seen = [];
  bus.subscribe(event => { if (event.kind === 'workspace.changed') seen.push(event.workspace); });
  try {
    assert.equal(runtime.currentWorkspace().name, 'first');
    await runtime.receive({ id: '1', chat: 'local-test', text: '/workspace second' });
    await assert.rejects(runtime.receive({ id: '2', chat: 'local-test', text: '/workspace unknown' }));
    assert.equal(runtime.currentWorkspace().name, 'second');
    assert.deepEqual(seen, ['second']);
  } finally { await runtime.close(); }
});

test('Console reports final reply display only when interactive and active', async t => {
  const { ConsoleUi } = await import('../dist/ui/console.js');
  const write = t.mock.method(process.stdout, 'write', () => true);
  const options = { terminal: true, localChat: 'local', sanitize: text => text };
  const session = { sessionId: 'turn', workspace: 'demo', chat: 'local' };
  const complete = { kind: 'reply', session, type: 'complete', text: 'final', revision: 2 };
  assert.equal(new ConsoleUi({ ...options, terminal: false }).render(complete), false);
  assert.equal(new ConsoleUi({ ...options, isAborted: () => true }).render(complete), false);
  const ui = new ConsoleUi(options);
  assert.notEqual(ui.render({ ...complete, type: 'delta', delta: 'draft', revision: 1 }), true);
  assert.equal(ui.render(complete), true);
  assert.notEqual(ui.render({ ...complete, type: 'delta', delta: 'pre', revision: 1 }), true);
  assert.equal(ui.render({ ...complete, text: 'prefix' }), true);
  assert.deepEqual(write.mock.calls.map(call => call.arguments[0]), ['draft', '\n', 'final\n', 'pre', 'fix', '\n']);
});

test('channel separates image errors, successful disconnect, and failed reconnect', async () => {
  const { createChannelListener } = await import('../dist/host/channel-listener.js');
  const bus = new HostEventBus();
  const controller = new AbortController();
  const seen = [];
  let connections = 0;
  const plugin = {
    id: 'fake', label: 'Fake', defaultTarget: () => undefined, outboxKey: () => `test-${process.pid}`,
    connect(_, handlers) {
      const attempt = ++connections;
      const connection = { notify: async () => {}, close() {} };
      const done = Promise.resolve().then(() => {
        if (attempt > 1) throw new Error('connection failure');
        handlers.onReady();
        handlers.onImageError({ chat: 'local' }, new Error('bad image'));
      });
      return { connection, done };
    },
  };
  const listener = createChannelListener({ plugin, settings: { channels: { fake: {} } }, bus,
    record() {}, onMessage() {}, aborted: () => controller.signal.aborted, signal: controller.signal });
  bus.subscribe(event => {
    if (event.kind === 'channel.notice') seen.push(['notice', listener.online()]);
    if (event.kind === 'channel.state') {
      seen.push([event.state, listener.online()]);
      if (event.state === 'error') controller.abort();
    }
  });
  await listener.start();
  assert.deepEqual(seen, [['ready', true], ['notice', true], ['offline', false], ['error', false]]);
});
