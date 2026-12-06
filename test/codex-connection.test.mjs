import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import test from 'node:test';

test('explicit Codex connection is shared by doctor and execution and invalidates stale verification', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-codex-'));
  const originalEnv = { ...process.env };
  try {
    const ws = { name: 'demo', root: dir };
    const home = join(dir, 'state');
    const env = { ...process.env, RIG_HOME: home, PATH: `${dir}${delimiter}${process.env.PATH}`, MOCK_PROBE_LOG: join(dir, 'probe') };
    delete env.RIG_CODEX_TEST_KEY;
    process.env = env;
    await mkdir(join(home, 'workspaces', 'demo'), { recursive: true });
    const conf = join(home, 'config.json');
    await writeFile(conf, JSON.stringify({ agents: ['codex'], current: 'demo', workspaces: { demo: dir } }));
    await writeFile(join(dir, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv[2] === 'inspect') console.log('fixture-container');
else if (process.argv[2] === 'exec') {
  fs.writeFileSync(process.env.MOCK_PROBE_LOG, JSON.stringify(process.argv.slice(2)));
  process.stdin.resume();
  process.stdin.on('end', () => {
    console.log(JSON.stringify({type:'thread.started', thread_id:'test'}));
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'RIG_OK'}}));
  });
}
`, { mode: 0o700 });
    const rig = (...args) => spawnSync(process.execPath, ['dist/cli.js', 'workspace', ...args], { env, encoding: 'utf8', timeout: 5000 });
    const set = model => rig('codex', 'set', 'demo', 'http://gateway.test:9999/v1', model, 'RIG_CODEX_TEST_KEY');
    assert.equal(rig('codex', 'set', 'demo', 'http://user:secret@gateway.test/v1', 'm', 'RIG_CODEX_TEST_KEY').status, 1);
    assert.equal(set('test-model').status, 0);
    const { agentLaunch, verifiedAgents, checkAgents } = await import('../dist/sandbox/index.js');
    const missing = rig('doctor', 'demo');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /缺少凭证环境变量 RIG_CODEX_TEST_KEY/);
    await assert.rejects(readFile(env.MOCK_PROBE_LOG), { code: 'ENOENT' });
    env.RIG_CODEX_TEST_KEY = process.env.RIG_CODEX_TEST_KEY = 'fixture-not-a-real-secret';
    assert.deepEqual(await checkAgents(ws, ['codex'], () => {}), ['codex']);
    const launch = await agentLaunch(ws, 'codex');
    const probe = JSON.parse(await readFile(env.MOCK_PROBE_LOG, 'utf8'));
    const normalize = args => args.map(arg => arg.startsWith('CODEX_HOME=/rig-agent/codex-exec-') ? 'CODEX_HOME=/rig-agent/codex-exec-ID' : arg);
    assert.deepEqual(normalize(probe), normalize([...launch.launcher.slice(1), 'codex', 'exec', ...launch.options, '--skip-git-repo-check', '--json', '-']));
    assert.ok(probe.includes('model_providers.rig_gateway.base_url="http://gateway.test:9999/v1"'));
    assert.ok(probe.includes('model_providers.rig_gateway.env_key="RIG_CODEX_TEST_KEY"'));
    assert.ok(probe.includes('model_providers.rig_gateway.wire_api="responses"'));
    assert.doesNotMatch(JSON.stringify(probe) + await readFile(conf, 'utf8'), /fixture-not-a-real-secret/);
    assert.deepEqual(await verifiedAgents(ws), ['codex']);
    await assert.rejects(agentLaunch(ws, 'codex', ['--model', 'different']), /模型不一致/);
    assert.equal(set('next-model').status, 0);
    assert.deepEqual(await verifiedAgents(ws), []);
    assert.equal(rig('codex', 'clear', 'demo').status, 0);
    assert.deepEqual((await agentLaunch(ws, 'codex')).options, []);
  } finally {
    process.env = originalEnv;
    await rm(dir, { recursive: true });
  }
});
