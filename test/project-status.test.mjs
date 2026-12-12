import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readProjectSnapshot, projectStatusLabel } from '../dist/sandbox/project-status.js';

const exec = promisify(execFile);

test('project snapshot reads repository folder, branch, head, dirty state, and large dirty trees', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rig-project-status-'));
  try {
    const repo = join(root, 'code', 'demo');
    await mkdir(repo, { recursive: true });
    await exec('git', ['-C', repo, 'init', '-q']);
    await exec('git', ['-C', repo, 'config', 'user.name', 'Test']);
    await exec('git', ['-C', repo, 'config', 'user.email', 'test@example.test']);
    await writeFile(join(repo, 'README.md'), 'initial\n');
    await exec('git', ['-C', repo, 'add', 'README.md']);
    await exec('git', ['-C', repo, 'commit', '-qm', 'initial commit']);
    await writeFile(join(repo, 'README.md'), 'changed\n');
    // Create enough untracked paths to exceed 4 KiB porcelain output.
    await Promise.all(Array.from({ length: 160 }, (_, i) => writeFile(join(repo, `untracked-very-long-filename-${i}.txt`), 'x')));
    const snapshot = await readProjectSnapshot({ name: 'demo', root });
    assert.equal(snapshot.availability, 'observed');
    assert.equal(snapshot.projects.length, 1);
    const project = snapshot.projects[0];
    assert.equal(project.name, 'demo');
    assert.equal(project.path, 'demo');
    assert.ok(project.branch);
    assert.match(project.head, /^[0-9a-f]{8}$/);
    assert.equal(project.dirty, true);
    assert.match(projectStatusLabel(project), /有改动/);
    assert.equal(projectStatusLabel({ name: 'sync', path: 'sync', isGit: true, branch: 'main', dirty: false, ahead: 2, behind: 1 }), 'main · 干净 · ↑2↓1');
    assert.equal(projectStatusLabel({ name: 'unknown', path: 'unknown', isGit: true }), '未确认 · 状态未确认');
    assert.equal(projectStatusLabel({ name: 'plain', path: 'plain', isGit: false }), '普通目录');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('project snapshot finds nested repositories, plain directories, missing code, and empty code', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rig-project-status-empty-'));
  try {
    await mkdir(join(root, 'code', 'tools', 'nested'), { recursive: true });
    await mkdir(join(root, 'code', 'plain-app'), { recursive: true });
    await exec('git', ['-C', join(root, 'code', 'tools', 'nested'), 'init', '-q']);
    const snapshot = await readProjectSnapshot({ name: 'nested', root });
    assert.equal(snapshot.availability, 'observed');
    assert.deepEqual(snapshot.projects.map(p => [p.path, p.isGit]), [['tools/nested', true], ['plain-app', false]]);
    const emptyCode = await mkdtemp(join(tmpdir(), 'rig-project-status-empty-code-'));
    try {
      await mkdir(join(emptyCode, 'code'));
      const emptyCodeSnapshot = await readProjectSnapshot({ name: 'empty-code', root: emptyCode });
      assert.equal(emptyCodeSnapshot.availability, 'empty');
      assert.deepEqual(emptyCodeSnapshot.projects, []);
    } finally { await rm(emptyCode, { recursive: true, force: true }); }
    const noCode = await mkdtemp(join(tmpdir(), 'rig-project-status-no-code-'));
    try {
      const noCodeSnapshot = await readProjectSnapshot({ name: 'no-code', root: noCode });
      assert.equal(noCodeSnapshot.availability, 'missing_code');
      assert.deepEqual(noCodeSnapshot.projects, []);
      await writeFile(join(noCode, 'code'), 'not-a-directory');
      const errorSnapshot = await readProjectSnapshot({ name: 'bad-code', root: noCode });
      assert.equal(errorSnapshot.availability, 'error');
    } finally { await rm(noCode, { recursive: true, force: true }); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('sidebar renders project snapshots only for the active workspace and disambiguates duplicate names', async () => {
  const { TuiUi } = await import('../dist/ui/tui/index.js');
  const ui = new TuiUi({ workspace: 'a', workspaces: [], localChat: 'local', agent: 'codex', channel: '', onOutput() {} });
  ui.render({
    kind: 'project.snapshot', workspace: 'b',
    snapshot: {
      checkedAt: 'now', availability: 'observed',
      projects: [
        { name: 'web', path: 'apps/web', isGit: true, branch: 'main', head: 'deadbeef', dirty: false, ahead: 1 },
        { name: 'web', path: 'packages/web', isGit: true, branch: 'dev', head: 'cafebabe', dirty: true },
      ],
    },
  });
  assert.ok(!ui.sidebarFields().join('\n').includes('apps/web'));
  ui.render({ kind: 'workspace.changed', workspace: 'b' });
  const text = ui.sidebarFields().join('\n');
  assert.match(text, /apps\/web/);
  assert.match(text, /packages\/web/);
  assert.match(text, /main · 干净 · ↑1/);
  assert.match(text, /dev · 有改动/);
});
