import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceAccessRoots } from '../dist/runtime/source-access.js';

const policy = {
  localOperator: 'owner',
  bindings: [{ channelId: 'wecom', sender: 'alice', operator: 'owner' }],
  grants: [{ operator: 'owner', workspace: 'demo', roots: ['/project/code', '/reference'] }],
};
const origin = { kind: 'channel', channelId: 'wecom', authenticatedSender: 'alice', privateAudience: true };

test('bound private sender and local operator resolve the same scoped roots', () => {
  assert.deepEqual(sourceAccessRoots(policy, origin, 'demo'), ['/project/code', '/reference']);
  assert.deepEqual(sourceAccessRoots(policy, origin, 'demo'), sourceAccessRoots(policy, { kind: 'local' }, 'demo'));
  assert.deepEqual(sourceAccessRoots(policy, origin, 'elsewhere'), []);
});

test('group audiences, unbound senders and ambiguous bindings fail closed', () => {
  for (const variant of [{ privateAudience: false }, { authenticatedSender: undefined }, { authenticatedSender: 'bob' }, { channelId: 'other' }]) {
    assert.deepEqual(sourceAccessRoots(policy, { ...origin, ...variant }, 'demo'), []);
  }
  assert.deepEqual(sourceAccessRoots({ ...policy, bindings: [...policy.bindings, ...policy.bindings] }, origin, 'demo'), []);
  assert.deepEqual(sourceAccessRoots(undefined, origin, 'demo'), []);
});

test('scoped reader allows text and rejects outside paths, symlink escapes and oversized files', async () => {
  const { mkdtemp, mkdir, writeFile, symlink, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { readAuthorizedSource } = await import('../dist/runtime/source-access.js');
  const dir = await mkdtemp(join(tmpdir(), 'rig-source-'));
  try {
    const root = join(dir, 'project');
    await mkdir(root);
    await writeFile(join(root, 'file'), 'hello');
    await writeFile(join(dir, 'outside'), 'private');
    await symlink(join(dir, 'outside'), join(root, 'escape'));
    await writeFile(join(root, 'large'), Buffer.alloc(65537, 65));
    assert.equal(await readAuthorizedSource([root], join(root, 'file')), 'hello');
    for (const path of [join(dir, 'outside'), join(root, 'escape'), join(root, 'large')]) {
      await assert.rejects(readAuthorizedSource([root], path));
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
