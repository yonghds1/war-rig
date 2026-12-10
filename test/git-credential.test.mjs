import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

test('persistent Git credentials are scoped by workspace and project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rig-credential-'));
  const run = (body) => execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { spawnSync } from 'node:child_process';
    import { configureCredential, removeCredential, inheritCredential, credentialMounts, credentialHelper } from './dist/core/git-credential.js';
    const url = 'http://gitlab.example/group/repo.git';
    const lookup = async (ws, path = 'group/repo.git') => {
      const dirs = (await credentialMounts(ws)).map(m => m.source);
      if (!dirs.length) return '';
      return spawnSync('git', ['-c', 'credential.helper=', '-c', 'credential.helper=' + credentialHelper(dirs), '-c', 'credential.useHttpPath=true', 'credential', 'fill'], {
        env: {...process.env, GIT_TERMINAL_PROMPT:'0'}, encoding:'utf8',
        input: 'protocol=http\\nhost=gitlab.example\\npath=' + path + '\\n\\n'
      }).stdout;
    };
    ${body}
  `], { env: { ...process.env, RIG_HOME: root } });
  try {
    run(`await configureCredential(undefined, url, 'bot', 'global-token'); await inheritCredential('demo', url, true);`);
    run(`
      assert.match(await lookup('demo'), /password=global-token/);
      assert.equal(await lookup('other'), '');
      assert.equal(await lookup('demo', 'group/other.git'), '');
      await configureCredential('demo', url, 'bot', 'local-token');
      assert.match(await lookup('demo'), /password=local-token/);
      await configureCredential(undefined, url, 'bot', 'rotated-token');
      await removeCredential('demo', url);
      assert.match(await lookup('demo'), /password=rotated-token/);
      await inheritCredential('demo', url, false);
      assert.equal(await lookup('demo'), '');
    `);
  } finally { await rm(root, { recursive: true, force: true }); }
});
