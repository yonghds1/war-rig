import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PermanentNoticeError, TaskOutbox, taskNoticeSummary } from '../dist/core/outbox.js';

test('unacknowledged task notices survive restart and retain original chat and order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-outbox-'));
  try {
    const first = new TaskOutbox(dir);
    const accepted = { chat: 'origin', text: 'accepted task' };
    const result = { chat: 'origin', text: 'task result' };
    await first.push(accepted);
    await first.push(result);
    await assert.rejects(first.flush(async () => { throw new Error('offline'); }), /offline/);
    const recovered = new TaskOutbox(dir);
    const sent = [];
    await recovered.flush(async notice => { sent.push(notice); });
    assert.deepEqual(sent, [accepted, result]);
    await recovered.flush(async () => { assert.fail('already acknowledged'); });
    assert.deepEqual(await readdir(dir), []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a send waiting for acknowledgement does not block durable writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-outbox-stalled-'));
  try {
    const box = new TaskOutbox(dir);
    await box.push({ chat: 'chat', text: 'accepted' });
    let entered, release;
    const started = new Promise(resolve => { entered = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    const sending = box.flush(async () => { entered(); await wait; });
    await started;
    try {
      await box.push({ chat: 'chat', text: 'done' });
      assert.equal((await readdir(dir)).length, 2);
    } finally { release(); await sending; }
    const delivered = [];
    await box.flush(async notice => { delivered.push(notice.text); });
    assert.deepEqual(delivered, ['done']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test('a permanently rejected notice is archived without blocking newer results', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-outbox-rejected-'));
  try {
    const box = new TaskOutbox(dir);
    await box.push({ chat: 'chat', text: 'too long' });
    await box.push({ chat: 'chat', text: 'result' });
    const delivered = [];
    await box.flush(async notice => {
      if (notice.text === 'too long') throw new PermanentNoticeError('too long');
      delivered.push(notice.text);
    });
    assert.deepEqual(delivered, ['result']);
    const rejected = join(dir, 'rejected');
    const diagnostic = (await readdir(rejected)).find(name => name.endsWith('.reason'));
    assert.equal(JSON.parse(await readFile(join(rejected, diagnostic), 'utf8')).reason, 'too long');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('long task notices are short UTF-8 summaries linked to the full record', () => {
  const id = '75edf7de-220c-497e-a538-534462efc60a';
  const result = taskNoticeSummary(`任务 ${id}：${'文字😃'.repeat(1200)}`);
  assert.ok(Buffer.byteLength(result, 'utf8') <= 1800);
  assert.ok(result.endsWith(`rig task ${id}`));
  assert.doesNotMatch(result, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
});
