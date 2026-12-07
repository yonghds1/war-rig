import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';

import { WeCom } from '../dist/channels/wecom/client.js';

async function until(predicate) {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail('Timed out waiting for the local WebSocket protocol');
}

async function fixture(t) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const frames = [];
  const messages = [];
  let peer;
  const ack = (frame, errcode = 0) => peer.send(JSON.stringify({
    cmd: frame.cmd, headers: frame.headers, errcode, body: {},
  }));
  let respond = frame => { if (frame.cmd !== 'aibot_respond_msg') ack(frame); };
  server.on('connection', socket => {
    peer = socket;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      frames.push({ ...frame, at: Date.now() });
      respond(frame);
    });
  });
  const client = new WeCom(`ws://127.0.0.1:${server.address().port}`);
  let markReady;
  const ready = new Promise(resolve => { markReady = resolve; });
  const done = client.run('bot', 'secret', 'owner', message => messages.push(message), markReady);
  void done.catch(() => {});
  t.after(async () => {
    t.mock.timers.reset();
    client.close();
    for (const socket of server.clients) socket.terminate();
    await done.catch(() => {});
    await new Promise(resolve => server.close(resolve));
  });
  await Promise.race([ready, done.then(() => { throw new Error('Disconnected before ready'); })]);
  return {
    client, frames, messages, ack, done,
    streams: () => frames.filter(frame => frame.cmd === 'aibot_respond_msg'),
    respond: handler => { respond = handler; },
    disconnect: () => peer.terminate(),
    async incoming(reqId = 'callback-1') {
      const count = messages.length;
      peer.send(JSON.stringify({
        cmd: 'aibot_msg_callback',
        ...(reqId ? { headers: { req_id: reqId } } : {}),
        body: {
          msgid: `message-${count}`, chatid: 'owner', chattype: 'single',
          from: { userid: 'owner' }, msgtype: 'text', text: { content: 'hello' },
        },
      }));
      await until(() => messages.length > count);
      return messages.at(-1);
    },
  };
}

function clock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  return t.mock.timers;
}

function snapshot(text, revision) { return { type: 'text_snapshot', text, revision }; }

function watch(promise) {
  let state = 'pending';
  void promise.then(() => { state = 'fulfilled'; }, () => { state = 'rejected'; });
  return () => state;
}

test('WeCom only exposes one reply capability for a valid inbound request', async t => {
  const f = await fixture(t);
  assert.equal((await f.incoming('')).reply, undefined);
  assert.throws(() => f.client.reply('invented'), /入站 req_id/);
  assert.throws(() => f.client.reply(''), /入站 req_id/);
  const first = await f.incoming('same-request');
  const duplicate = await f.incoming('same-request');
  assert.equal(first.reply, duplicate.reply);
  assert.equal(f.client.reply('same-request'), first.reply);
  const session = first.reply.createSession();
  assert.throws(() => duplicate.reply.createSession(), /只能创建一个/);
  const completion = session.complete({ text: 'final only', revision: 1 });
  const state = watch(completion);
  await until(() => f.streams().length === 1);
  assert.equal(state(), 'pending');
  assert.deepEqual(f.streams()[0].body.stream, {
    id: f.streams()[0].body.stream.id, content: 'final only', finish: true,
  });
  assert.equal(f.streams()[0].headers.req_id, 'same-request');
  f.ack(f.streams()[0]);
  await completion;
  assert.equal(session.complete({ text: 'ignored', revision: 2 }), completion);
  await session.abort();
  session.publish(snapshot('ignored', 3));
  assert.equal(f.streams().length, 1);
});

test('WeCom coalesces slow-ACK snapshots, keeps global revisions, and shares final confirmation', async t => {
  const f = await fixture(t);
  const session = (await f.incoming()).reply.createSession();
  const time = clock(t);
  session.publish({ type: 'text_delta', delta: 'not appended', text: 'one', revision: 1 });
  await until(() => f.streams().length === 1);
  assert.equal(f.streams()[0].body.stream.content, 'one');
  for (let revision = 2; revision <= 1000; revision++) session.publish(snapshot(`text-${revision}`, revision));
  time.tick(6300);
  await delay(20);
  assert.equal(f.streams().length, 1, 'no backlog is sent before the in-flight ACK');
  f.ack(f.streams()[0]);
  await until(() => f.streams().length === 2);
  assert.equal(f.streams()[1].body.stream.content, 'text-1000');
  assert.equal(f.streams()[1].body.stream.finish, false);
  f.ack(f.streams()[1]);
  await delay(20);
  session.publish(snapshot('stale-after-flush', 999));
  session.publish(snapshot('conflicting-duplicate', 1000));
  time.tick(2100);
  await delay(20);
  assert.equal(f.streams().length, 2, 'ACKed revision remains the global high-water mark');
  session.publish(snapshot('queued', 1001));
  await until(() => f.streams().length === 3);
  session.publish(snapshot('replace queued', 1002));
  const completion = session.complete({ text: 'authoritative final', revision: 1003 });
  assert.equal(session.complete({ text: 'second completion must not win', revision: 1004 }), completion);
  const state = watch(completion);
  time.tick(2100);
  await delay(20);
  assert.equal(f.streams().length, 3);
  assert.equal(state(), 'pending');
  f.ack(f.streams()[2]);
  await until(() => f.streams().length === 4);
  const final = f.streams()[3];
  assert.equal(final.body.stream.content, 'authoritative final');
  assert.equal(final.body.stream.finish, true);
  assert.equal(new Set(f.streams().map(frame => frame.body.stream.id)).size, 1);
  assert.ok(f.streams().every(frame => frame.headers.req_id === 'callback-1'));
  assert.equal(state(), 'pending', 'sending the final frame is not confirmation');
  f.ack(final);
  await completion;
  time.tick(600_000);
  await delay(20);
  assert.equal(f.streams().length, 4, 'completed session releases all send timers');
});

test('WeCom uses a connection-wide serial lane with at least two seconds between sends', async t => {
  const f = await fixture(t);
  const a = (await f.incoming('a')).reply.createSession();
  const b = (await f.incoming('b')).reply.createSession();
  const time = clock(t);
  a.publish(snapshot('a1', 1));
  b.publish(snapshot('b1', 1));
  await until(() => f.streams().length === 1);
  time.tick(1000);
  f.ack(f.streams()[0]);
  await delay(20);
  assert.equal(f.streams().length, 1);
  time.tick(1099);
  await delay(20);
  assert.equal(f.streams().length, 1);
  time.tick(1);
  await until(() => f.streams().length === 2);
  assert.equal(f.streams()[1].headers.req_id, 'b');
  assert.ok(f.streams()[1].at - f.streams()[0].at >= 2100);
  const abortA = a.abort();
  const abortB = b.abort();
  time.tick(2100);
  await delay(20);
  assert.equal(f.streams().length, 2, 'abort also waits for the outstanding ACK');
  f.ack(f.streams()[1]);
  await until(() => f.streams().length === 3);
  f.ack(f.streams()[2]);
  await delay(20);
  time.tick(2100);
  await until(() => f.streams().length === 4);
  f.ack(f.streams()[3]);
  await Promise.all([abortA, abortB]);
  assert.ok(f.streams().slice(2).every(frame => frame.body.stream.finish));
});

test('WeCom complete never resurrects an older or equal revision', async t => {
  const f = await fixture(t);
  const session = (await f.incoming()).reply.createSession();
  const time = clock(t);
  session.publish(snapshot('new', 10));
  await until(() => f.streams().length === 1);
  f.ack(f.streams()[0]);
  await delay(20);
  const completion = session.complete({ text: 'old', revision: 9 });
  time.tick(2100);
  await until(() => f.streams().length === 2);
  assert.equal(f.streams()[1].body.stream.content, 'new');
  assert.equal(f.streams()[1].body.stream.finish, true);
  f.ack(f.streams()[1]);
  await completion;
});

test('WeCom propagates final rejection, keeps complete idempotent, and allows ordinary notification fallback', async t => {
  const f = await fixture(t);
  const session = (await f.incoming()).reply.createSession();
  const time = clock(t);
  const completion = session.complete({ text: 'final', revision: 1 });
  const rejected = assert.rejects(completion, /45009/);
  assert.equal(session.complete({ text: 'retry', revision: 2 }), completion);
  await until(() => f.streams().length === 1);
  f.ack(f.streams()[0], 45009);
  await rejected;
  await assert.rejects(session.complete({ text: 'retry', revision: 3 }), /45009/);
  await f.client.notify('owner', 'ordinary fallback');
  assert.equal(f.frames.at(-1).cmd, 'aibot_send_msg');
  const aborted = session.abort('cleanup');
  const abortRejected = assert.rejects(aborted, /40001/);
  assert.equal(session.abort(), aborted);
  time.tick(2100);
  await until(() => f.streams().length === 2);
  assert.equal(f.streams()[1].body.stream.finish, true);
  f.ack(f.streams()[1], 40001);
  await abortRejected;
  await assert.rejects(session.complete({ text: 'must not succeed', revision: 4 }), /45009/);
  time.tick(600_000);
  await delay(20);
  assert.equal(f.streams().length, 2, 'no automatic retry loop');
});

test('WeCom abort closes an attempted partial stream without sending unsent text or claiming complete success', async t => {
  const f = await fixture(t);
  const session = (await f.incoming()).reply.createSession();
  const time = clock(t);
  session.publish(snapshot('already sent', 1));
  await until(() => f.streams().length === 1);
  session.publish(snapshot('never sent', 2));
  const completion = session.complete({ text: 'also never sent', revision: 3 });
  const completionRejected = assert.rejects(completion, /cancelled/);
  const aborted = session.abort(new Error('cancelled'));
  const state = watch(aborted);
  await completionRejected;
  time.tick(2100);
  await delay(20);
  assert.equal(f.streams().length, 1);
  assert.equal(state(), 'pending');
  f.ack(f.streams()[0]);
  await until(() => f.streams().length === 2);
  assert.equal(f.streams()[1].body.stream.content, 'already sent');
  assert.equal(f.streams()[1].body.stream.finish, true);
  f.ack(f.streams()[1]);
  await aborted;
  await assert.rejects(session.complete({ text: 'no resurrection', revision: 4 }), /cancelled/);
  assert.throws(() => session.publish(snapshot('late', 5)), /cancelled/);
  time.tick(600_000);
  await delay(20);
  assert.equal(f.streams().length, 2);
});

test('WeCom abort before the first send does not open a platform stream', async t => {
  const f = await fixture(t);
  const session = (await f.incoming()).reply.createSession();
  const time = clock(t);
  await session.abort();
  await assert.rejects(session.complete({ text: 'late', revision: 1 }), /中止/);
  time.tick(600_000);
  await delay(20);
  assert.equal(f.streams().length, 0);
});

test('WeCom times out once and never reuses that req_id for a late ACK', async t => {
  const f = await fixture(t);
  const session = (await f.incoming('timeout-id')).reply.createSession();
  const time = clock(t);
  session.publish(snapshot('partial', 1));
  await until(() => f.streams().length === 1);
  session.publish(snapshot('queued', 2));
  const completion = session.complete({ text: 'final', revision: 3 });
  const rejected = assert.rejects(completion, /超时/);
  time.tick(10_000);
  await rejected;
  f.ack(f.streams()[0]); // Deliberately late; must not confirm any new operation.
  await delay(20);
  const aborted = session.abort();
  const abortRejected = assert.rejects(aborted, /req_id 已失效/);
  time.tick(2100);
  await abortRejected;
  await assert.rejects(session.complete({ text: 'retry', revision: 4 }), /超时/);
  await f.client.notify('owner', 'fallback after timeout');
  assert.equal(f.streams().length, 1);
  assert.throws(() => f.client.reply('timeout-id').createSession(), /只能创建一个/);
});

test('WeCom disconnect rejects requests immediately and old capabilities cannot attach to a new connection', async t => {
  const f = await fixture(t);
  const idleCapability = (await f.incoming('not-yet-created')).reply;
  const session = (await f.incoming('same-on-new-connection')).reply.createSession();
  f.respond(() => {});
  const pendingNotice = f.client.notify('owner', 'pending notice');
  const noticeRejected = assert.rejects(pendingNotice, /断开|关闭/);
  await until(() => f.frames.some(frame => frame.cmd === 'aibot_send_msg'));
  const completion = session.complete({ text: 'pending final', revision: 1 });
  const completeRejected = assert.rejects(completion, /断开|关闭/);
  // Hold the final ACK as well.
  f.respond(() => {});
  await until(() => f.streams().length === 1);
  f.disconnect();
  await Promise.all([noticeRejected, completeRejected, f.done]);
  assert.throws(() => idleCapability.createSession(), /断开|关闭/);
  await assert.rejects(f.client.notify('owner', 'closed'), /断开|关闭/);
  const fresh = await fixture(t);
  const freshSession = (await fresh.incoming('same-on-new-connection')).reply.createSession();
  const freshCompletion = freshSession.complete({ text: 'fresh', revision: 1 });
  await until(() => fresh.streams().length === 1);
  fresh.ack(fresh.streams()[0]);
  await freshCompletion;
  assert.equal(f.streams().length, 1);
});

test('WeCom enforces UTF-8 byte limits and retains failure after best-effort abort', async t => {
  const f = await fixture(t);
  const exact = (await f.incoming('exact')).reply.createSession();
  const invalid = (await f.incoming('oversize')).reply.createSession();
  const time = clock(t);
  const text = `${'你'.repeat(6826)}ab`;
  assert.equal(Buffer.byteLength(text), 20_480);
  const completion = exact.complete({ text, revision: 1 });
  await until(() => f.streams().length === 1);
  f.ack(f.streams()[0]);
  await completion;
  assert.throws(() => invalid.publish(snapshot(`${text}x`, 1)), /20480 字节/);
  await assert.rejects(invalid.complete({ text: 'small again', revision: 2 }), /20480 字节/);
  await invalid.abort();
  const partial = (await f.incoming('partial-overflow')).reply.createSession();
  time.tick(2100);
  partial.publish(snapshot('safe partial', 1));
  await until(() => f.streams().length === 2);
  f.ack(f.streams()[1]);
  await delay(20);
  await assert.rejects(partial.complete({ text: `${text}x`, revision: 2 }), /20480 字节/);
  const abort = partial.abort();
  time.tick(2100);
  await until(() => f.streams().length === 3);
  assert.equal(f.streams()[2].body.stream.content, 'safe partial');
  assert.equal(f.streams()[2].body.stream.finish, true);
  f.ack(f.streams()[2]);
  await abort;
  await assert.rejects(partial.complete({ text: 'still fails', revision: 3 }), /20480 字节/);
  time.tick(600_000);
  await delay(20);
  assert.equal(f.streams().length, 3);
});

test('WeCom sends every UTF-8-safe notice fragment after an oversized stream fails', async t => {
  const f = await fixture(t);
  const session = (await f.incoming()).reply.createSession();
  const time = clock(t);
  // 第一片边界前放四字节 emoji，后续混合中文、组合 emoji 和换行。
  const text = `${'中'.repeat(6826)}😀${'中文👩🏽‍💻🙂\n'.repeat(2600)}结尾🚀`;
  assert.ok(Buffer.byteLength(text) > 3 * 20_480);
  await assert.rejects(session.complete({ text, revision: 1 }), /20480 字节/);
  assert.equal(f.streams().length, 0);
  f.respond(frame => { if (frame.cmd !== 'aibot_send_msg') f.ack(frame); });
  const notices = () => f.frames.filter(frame => frame.cmd === 'aibot_send_msg');
  const notification = f.client.notify('owner', text);
  const state = watch(notification);
  const contents = [];
  for (let index = 0; contents.join('').length < text.length; index++) {
    await until(() => notices().length === index + 1);
    const frame = notices()[index];
    assert.equal(frame.body.msgtype, 'markdown');
    assert.equal(frame.body.chatid, 'owner');
    const content = frame.body.markdown.content;
    assert.ok(Buffer.byteLength(content, 'utf8') <= 20_480);
    assert.ok(content.length > 0);
    assert.equal(content.includes('�'), false);
    contents.push(content);
    if (index === 0) {
      assert.equal(content, '中'.repeat(6826));
      // 即使限流窗口已过，也不能在上一片确认前发送下一片。
      time.tick(6300);
      await delay(20);
      assert.equal(notices().length, 1);
    }
    assert.equal(state(), 'pending');
    f.ack(frame);
    await delay(20);
    if (contents.join('').length < text.length) {
      time.tick(2099);
      await delay(20);
      assert.equal(notices().length, index + 1);
      time.tick(1);
    }
  }
  await notification;
  assert.equal(contents.join(''), text);
  assert.ok(notices().every((frame, index, all) => index === 0 || frame.at - all[index - 1].at >= 2100));
  time.tick(60_000);
  await delay(20);
  assert.equal(notices().length, contents.length);
  // 短通知和空正文仍然各发送一次，不新增等待或分片标记。
  f.respond(frame => f.ack(frame));
  await f.client.notify('owner', '');
  await f.client.notify('owner', '短通知😀');
  assert.deepEqual(notices().slice(-2).map(frame => frame.body.markdown.content), ['', '短通知😀']);
});

test('WeCom stops a multipart notice on rejection and does not retry or report success', async t => {
  const f = await fixture(t);
  const time = clock(t);
  f.respond(frame => { if (frame.cmd !== 'aibot_send_msg') f.ack(frame); });
  const notices = () => f.frames.filter(frame => frame.cmd === 'aibot_send_msg');
  const notification = f.client.notify('owner', '🚀'.repeat(16_000));
  const rejected = assert.rejects(notification, /45009/);
  await until(() => notices().length === 1);
  f.ack(notices()[0]);
  await delay(20);
  time.tick(2100);
  await until(() => notices().length === 2);
  f.ack(notices()[1], 45009);
  await rejected;
  time.tick(60_000);
  await delay(20);
  assert.equal(notices().length, 2);
});

test('WeCom retains a background partial rejection until complete and only abort attempts a finish', async t => {
  const f = await fixture(t);
  const session = (await f.incoming()).reply.createSession();
  const time = clock(t);
  session.publish(snapshot('visible partial', 1));
  await until(() => f.streams().length === 1);
  session.publish(snapshot('queued but never sent', 2));
  f.ack(f.streams()[0], 45009);
  await delay(20);
  assert.throws(() => session.publish(snapshot('late publish', 3)), /45009/);
  await assert.rejects(session.complete({ text: 'final', revision: 4 }), /45009/);
  time.tick(6300);
  await delay(20);
  assert.equal(f.streams().length, 1, 'complete does not retry a rejected partial');
  const aborted = session.abort(new Error('PRIVATE REASON MUST NOT LEAVE THE PLUGIN'));
  await until(() => f.streams().length === 2);
  assert.equal(f.streams()[1].body.stream.content, 'visible partial');
  assert.equal(f.streams()[1].body.stream.finish, true);
  assert.doesNotMatch(JSON.stringify(f.streams()), /PRIVATE REASON/);
  f.ack(f.streams()[1]);
  await aborted;
  await assert.rejects(session.complete({ text: 'not success', revision: 5 }), /45009/);
});

test('WeCom abort waits for an already-in-flight final without sending a duplicate finish', async t => {
  const f = await fixture(t);
  const session = (await f.incoming()).reply.createSession();
  const time = clock(t);
  const completion = session.complete({ text: 'final in flight', revision: 1 });
  await until(() => f.streams().length === 1);
  const completeRejected = assert.rejects(completion, /cancelled/);
  const aborted = session.abort(new Error('cancelled'));
  const state = watch(aborted);
  await completeRejected;
  time.tick(2100);
  await delay(20);
  assert.equal(state(), 'pending');
  f.ack(f.streams()[0]);
  await aborted;
  time.tick(600_000);
  await delay(20);
  assert.equal(f.streams().length, 1);
  await assert.rejects(session.complete({ text: 'must remain failed', revision: 2 }), /cancelled/);
});

test('WeCom applies the stream throttle with real timers as well as mocked time', async t => {
  const f = await fixture(t);
  const session = (await f.incoming()).reply.createSession();
  session.publish(snapshot('partial', 1));
  await until(() => f.streams().length === 1);
  const completion = session.complete({ text: 'final', revision: 2 });
  f.ack(f.streams()[0]);
  // until() deliberately only waits two seconds; this send must take longer.
  await delay(2150);
  await until(() => f.streams().length === 2);
  assert.ok(f.streams()[1].at - f.streams()[0].at >= 2000);
  assert.equal(f.streams()[1].body.stream.finish, true);
  f.ack(f.streams()[1]);
  await completion;
});

test('WeCom expires capabilities from callback receipt and cancels queued final sends', async t => {
  const f = await fixture(t);
  const time = clock(t);
  const late = (await f.incoming('late-create')).reply;
  const blocker = (await f.incoming('blocker')).reply.createSession();
  const queued = (await f.incoming('queued-expiry')).reply.createSession();
  blocker.publish(snapshot('blocks lane', 1));
  await until(() => f.streams().length === 1);
  const completion = queued.complete({ text: 'must expire', revision: 1 });
  const rejected = assert.rejects(completion, /有效期/);
  time.tick(5 * 60_000);
  await rejected;
  assert.throws(() => late.createSession(), /有效期/);
  await assert.rejects(blocker.complete({ text: 'expired', revision: 2 }), /超时|有效期/);
  await delay(20);
  assert.equal(f.streams().length, 1);
});
