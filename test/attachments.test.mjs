import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseAskArgs, parseInteractiveInput, pruneAttachments, stageAttachment } from '../dist/core/attachments.js';
import { isPasteKey } from '../dist/core/clipboard.js';

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

test('parses ask --image flags and interactive /image commands', () => {
  const ask = parseAskArgs(['-i', '/tmp/a.png', '--image', '/tmp/b.jpg', 'check', 'ui']);
  assert.equal(ask.text, 'check ui');
  assert.deepEqual(ask.images, [
    { kind: 'image', sourcePath: '/tmp/a.png' },
    { kind: 'image', sourcePath: '/tmp/b.jpg' },
  ]);
  assert.throws(() => parseAskArgs(['--image']), /用法/);

  assert.deepEqual(parseInteractiveInput('/image "/tmp/my shot.png" explain error'), {
    text: 'explain error',
    attachments: [{ kind: 'image', sourcePath: '/tmp/my shot.png' }],
  });
  assert.deepEqual(parseInteractiveInput('/img /tmp/shot.png'), {
    text: '',
    attachments: [{ kind: 'image', sourcePath: '/tmp/shot.png' }],
  });
  assert.deepEqual(parseInteractiveInput('/paste check this error'), {
    text: 'check this error',
    paste: true,
  });
  assert.deepEqual(parseInteractiveInput('/paste'), {
    text: '',
    paste: true,
  });
  assert.deepEqual(parseInteractiveInput('plain text'), { text: 'plain text' });
  assert.equal(isPasteKey({ name: 'v', ctrl: true }), true);
  assert.equal(isPasteKey({ name: 'v', meta: true }), false);
  assert.equal(isPasteKey({ name: 'v', ctrl: false, meta: false }), false);
  assert.equal(isPasteKey({ name: 'c', ctrl: true }), false);
});

test('stages valid image into agent-home/attachments and rejects non-images', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-attach-'));
  const oldHome = process.env.RIG_HOME;
  try {
    const srcImg = join(dir, 'sample.png');
    const badFile = join(dir, 'not-img.png');
    await writeFile(srcImg, PNG_1X1);
    await writeFile(badFile, 'not a png');

    const stored = await stageAttachment({ name: 'test-ws', root: dir }, { kind: 'image', sourcePath: srcImg });
    assert.match(stored.id, /^img-[a-f0-9]{8}$/);
    assert.equal(stored.mimeType, 'image/png');
    assert.equal(stored.containerPath, `/rig-agent/attachments/${stored.id}.png`);
    assert.deepEqual(await readFile(stored.hostPath), PNG_1X1);

    const fromBuffer = await stageAttachment({ name: 'test-ws', root: dir }, { kind: 'image', data: PNG_1X1 });
    assert.equal(fromBuffer.mimeType, 'image/png');
    assert.deepEqual(await readFile(fromBuffer.hostPath), PNG_1X1);

    const fileStored = await stageAttachment({ name: 'test-ws', root: dir }, { kind: 'file', name: 'app.log', data: Buffer.from('error line 1\n') });
    assert.match(fileStored.id, /^file-[a-f0-9]{8}$/);
    assert.equal(fileStored.kind, 'file');
    assert.equal(fileStored.containerPath, `/rig-agent/attachments/${fileStored.id}.log`);

    const pruneDir = join(dir, 'prune-test');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(pruneDir, { recursive: true });
    await writeFile(join(pruneDir, 'old.png'), '1');
    await writeFile(join(pruneDir, 'mid.png'), '2');
    await writeFile(join(pruneDir, 'new.png'), '3');
    const now = Date.now();
    await utimes(join(pruneDir, 'old.png'), new Date(now - 10_000), new Date(now - 10_000));
    await utimes(join(pruneDir, 'mid.png'), new Date(now - 2_000), new Date(now - 2_000));
    await utimes(join(pruneDir, 'new.png'), new Date(now - 1_000), new Date(now - 1_000));
    const removed = await pruneAttachments(pruneDir, { now, maxAgeMs: 5_000, maxFiles: 1 });
    assert.equal(removed, 2);

    await assert.rejects(
      stageAttachment({ name: 'test-ws', root: dir }, { kind: 'image', sourcePath: badFile }),
      /仅支持 PNG、JPEG、GIF 或 WebP/,
    );
  } finally {
    if (oldHome === undefined) delete process.env.RIG_HOME;
    else process.env.RIG_HOME = oldHome;
    await rm(dir, { recursive: true, force: true });
  }
});
