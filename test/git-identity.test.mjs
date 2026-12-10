import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('sandbox defaults follow host Git while repository identity takes precedence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rig-git-identity-'));
  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { execFileSync } from 'node:child_process';
      import { mkdir, readFile, writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      import { syncGitIdentity, gitIdentityStatus } from './dist/sandbox/git-identity.js';
      const ws = { name: 'demo', root: process.env.RIG_HOME };
      const dir = join(ws.root, 'workspaces', ws.name, 'agent-home');
      const repo = join(ws.root, 'repo');
      const global = join(dir, '.gitconfig');
      await mkdir(dir, { recursive: true });
      await mkdir(repo);
      await writeFile(global, '[core]\\n\\tautocrlf = false\\n');
      const git = (args, env = process.env) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
      const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
      git(['init', '-q']);
      git(['config', '--global', 'user.name', 'Host Name']);
      git(['config', '--global', 'user.email', 'host@example.test']);
      const settings = { agents: [], workspaces: { demo: ws.root } };
      await Promise.all([syncGitIdentity(ws, settings), syncGitIdentity(ws, settings)]);
      assert.match(await gitIdentityStatus(ws, settings), /已同步/);
      for (const role of ['AUTHOR', 'COMMITTER']) assert.match(git(['var', 'GIT_' + role + '_IDENT'], env), /^Host Name <host@example.test>/);
      git(['config', 'user.email', 'repo@example.test'], env);
      assert.match(git(['var', 'GIT_AUTHOR_IDENT'], env), /repo@example.test/);
      git(['config', '--unset', 'user.email'], env);
      await syncGitIdentity(ws, { ...settings, git: { name: 'Override', email: 'override@example.test' } });
      assert.match(git(['var', 'GIT_AUTHOR_IDENT'], env), /override@example.test/);
      git(['config', '--global', 'user.email', 'new@example.test']);
      await syncGitIdentity(ws, settings);
      assert.match(git(['var', 'GIT_COMMITTER_IDENT'], env), /new@example.test/);
      for (const [host, name] of [['github.com', 'personal'], ['gitlab.example.test', 'work']]) {
        const path = join(ws.root, 'code', name);
        await mkdir(path, { recursive: true });
        execFileSync('git', ['init', '-q', path]);
        execFileSync('git', ['-C', path, 'remote', 'add', 'origin', 'https://' + host + '/org/repo']);
        await writeFile(join(ws.root, name + '.gitconfig'), '[user]\\nemail = ' + name + '@example.test\\n');
        git(['config', '--global', '--add', 'includeIf.hasconfig:remote.*.url:https://' + host + '/**.path', join(ws.root, name + '.gitconfig')]);
      }
      await syncGitIdentity(ws, settings);
      const managed = join(dir, '.rig-git-identity');
      const containerConfig = await readFile(managed, 'utf8');
      assert.match(containerConfig, new RegExp('gitdir:/workspace/personal/[.]git'));
      const checkRepositories = (expected) => {
        for (const name of ['personal', 'work']) {
          const email = execFileSync('git', ['-C', join(ws.root, 'code', name), 'config', '--get', 'user.email'], { env, encoding: 'utf8' }).trim();
          assert.equal(email, (expected ?? name) + '@example.test');
        }
      };
      await writeFile(managed, containerConfig.replaceAll('/workspace/', join(ws.root, 'code') + '/'));
      checkRepositories();
      await syncGitIdentity(ws, { ...settings, git: { name: 'Override', email: 'override@example.test' } });
      checkRepositories('override');
      const workspaceGit = { demo: { name: 'Workspace', email: 'workspace@example.test' } };
      const projectGit = { demo: Object.fromEntries(['personal', 'work'].map(name => [name, { name, email: name + '@example.test' }])) };
      await syncGitIdentity(ws, { ...settings, workspaceGit, projectGit });
      const mapContainerPaths = async () => writeFile(managed, (await readFile(managed, 'utf8')).replaceAll('/workspace/', join(ws.root, 'code') + '/'));
      await mapContainerPaths();
      checkRepositories();
      await syncGitIdentity(ws, { ...settings, workspaceGit });
      await mapContainerPaths();
      checkRepositories('workspace');
      git(['config', '--global', '--unset', 'user.email']);
      await syncGitIdentity(ws, settings);
      assert.equal(git(['config', '--get', 'core.autocrlf'], env), 'false');
      assert.equal((await readFile(global, 'utf8')).split('Rig managed Git identity').length, 2);
      assert.throws(() => git(['config', '--get', 'user.email'], env));
    `], { env: { ...process.env, RIG_HOME: root, GIT_CONFIG_GLOBAL: join(root, 'host.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0' }, stdio: 'inherit' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('promote copies explicit workspace identity and protects an existing global default', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rig-git-promote-'));
  try {
    const { writeFile, readFile } = await import('node:fs/promises');
    const path = join(root, 'config.json');
    const identity = { name: 'Work', email: 'work@example.test' };
    const config = { agents: [], workspaces: { demo: root }, workspaceGit: { demo: identity }, git: { name: 'Personal', email: 'me@example.test' } };
    await writeFile(path, JSON.stringify(config));
    const promote = (...args) => execFileSync(process.execPath, ['dist/cli.js', 'git', 'identity', 'promote', 'demo', ...args], { env: { ...process.env, RIG_HOME: root }, stdio: 'pipe' });
    assert.throws(() => promote(), /--force/);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), config);
    promote('--force');
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { ...config, git: identity });
  } finally { await rm(root, { recursive: true, force: true }); }
});
