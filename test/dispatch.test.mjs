import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join, delimiter } from 'node:path';
import test from 'node:test';

const mainAgent = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const spec = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1])).mcpServers.rig;
const connection = JSON.parse(fs.readFileSync(spec.args.at(-1)));
async function call(name, args) {
  const response = await fetch(connection.url, {
    method: 'POST', headers: { authorization: 'Bearer ' + connection.token },
    body: JSON.stringify({id: 1, method: 'tools/call', params: {name, arguments: args}}),
  });
  const result = await response.json();
  if (result.error) throw Error(result.error.message);
  return JSON.parse(result.result.content[0].text);
}
(async () => {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  if (input.endsWith('docker smoke')) await call('dispatch', {agent:'codex', task:'write demo marker'});
  else if (input.endsWith('legacy mode')) await call('dispatch', {agent:'codex', task:'do not modify', mode:'read-only'});
  else if (input.endsWith('executor failure')) await call('dispatch', {agent:'codex', task:'executor failure'});
  else if (input.endsWith('source status')) {
    const status = await call('status', {});
    await call('report', {message: status.sandbox.state + ':' + status.status});
  } else if (input.endsWith('只读分析项目结构')) {
    if (!input.includes('保留用户指定的范围') || !input.includes('宿主 Rig 会检查就绪')) throw Error('Missing dispatch routing instructions');
    const {id} = await call('dispatch', {agent:'codex', task:'只读取 /workspace/README.md，禁止修改文件'});
    if (!id) throw Error('Missing execution id');
    await call('report', {message:'只读任务已受理'});
  }
  else if (input.endsWith('queue fixture')) {
    const a = await call('dispatch', {agent:'codex', task:'first queued fixture'});
    const b = await call('dispatch', {agent:'codex', task:'cancel queued fixture'});
    const c = await call('dispatch', {agent:'codex', task:'last queued fixture'});
    if (b.status !== 'queued' || c.status !== 'queued') throw Error('Expected queued status');
    await call('stop', {taskId:b.id});
    fs.writeFileSync(process.env.RIG_FIXTURE_RELEASE + '-ids', JSON.stringify([a.id,b.id,c.id]));
  }
  else if (input.endsWith('start task')) await call('dispatch', {agent:'codex', task:'test task'});
  else if (input.endsWith('placeholder output')) await call('dispatch', {agent:'codex', task:'placeholder output'});
  else if (input.endsWith('status now')) {
    await call('refresh_service', {service: 'backend'});
    const execution = await call('status', {});
    await call('report', {message: execution.status});
    fs.writeFileSync(process.env.RIG_FIXTURE_RELEASE, 'go');
  } else if (input.includes('READONLY_FIXTURE')) await call('report', {message:'READONLY_FIXTURE'});
  else if (input.includes('RIG_DOCKER_OK')) await call('report', {message:'RIG_DOCKER_OK'});
  else if (input.includes('状态：blocked')) await call('report', {message: input.slice(-600)});
  else await call('report', {message: input.includes('刷新完成，就绪检查通过') ? 'refresh completed' : 'refresh missing'});
  console.log(JSON.stringify({type:'result',session_id:'fixed-session',result:'ack'}));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`;

const docker = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'inspect' && args[2] === '{{json .Mounts}}') console.log(JSON.stringify([{ Source: require('node:path').join(require('node:path').dirname(process.env.RIG_FIXTURE_RELEASE), 'code'), Destination: '/workspace' }, { Source: require('node:path').join(process.env.RIG_HOME, 'workspaces', args[3].slice(4), 'agent-home'), Destination: '/rig-agent' }]));
else if (args[0] === 'inspect') console.log(args[2]?.includes('State.Running}}') && !args[2]?.includes('.Id') ? 'true' : 'fixture-id');
else if (args[0] === 'exec' && args[1] === '-i') {
  const timer = setInterval(() => {
    if (!fs.existsSync(process.env.RIG_FIXTURE_RELEASE)) return;
    clearInterval(timer);
    console.log(JSON.stringify({type:'thread.started',thread_id:'child-session'}));
  }, 20);
}
`;

test('main session answers while child runs and reports completion to original chat', { timeout: 10000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-dispatch-'));
  const before = { ...process.env };
  let runtime;
  try {
    const state = join(dir, 'state');
    const configPath = join(state, 'workspaces', 'demo');
    await mkdir(configPath, { recursive: true });
    await mkdir(join(dir, 'code'));
    await writeFile(join(configPath, 'agents.json'), JSON.stringify({ id: 'fixture-id', agents: ['codex'] }));
    await writeFile(join(configPath, 'sandbox.json'), JSON.stringify({
      version: 1, app: { cwd: 'code', health: ['true'], refresh: { backend: ['true'] } },
    }));
    await writeFile(join(dir, 'claude'), mainAgent, { mode: 0o700 });
    await writeFile(join(dir, 'docker'), docker, { mode: 0o700 });
    process.env.PATH = `${dir}${delimiter}${before.PATH}`;
    process.env.RIG_HOME = state;
    process.env.RIG_FIXTURE_RELEASE = join(dir, 'release');
    const { Runtime } = await import('../dist/runtime/index.js');
    const messages = [];
    runtime = new Runtime({ current: 'demo', main: 'claude', agents: ['claude', 'codex'], workspaces: { demo: dir } },
      async (chat, text) => { messages.push({ chat, text }); });
    await runtime.receive({ id: 'm1', chat: 'origin', text: 'start task' });
    await runtime.receive({ id: 'm2', chat: 'follow-up', text: 'status now' });
    await runtime.idle();
    assert.deepEqual(messages, [
      { chat: 'origin', text: '[demo] ack' },
      { chat: 'follow-up', text: '[demo] running' },
      { chat: 'origin', text: '[demo] refresh completed' },
    ]);
    await rm(join(dir, 'release'));
    await runtime.receive({ id: 'queue', chat: 'origin', text: 'queue fixture' });
    const ids = JSON.parse(await readFile(join(dir, 'release-ids'), 'utf8'));
    const readTask = async id => JSON.parse(await readFile(join(state, 'tasks', id + '.json'), 'utf8'));
    for (let i = 0; i < 50 && (await readTask(ids[1])).status !== 'stopped'; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal((await readTask(ids[1])).status, 'stopped');
    assert.equal((await readTask(ids[2])).status, 'queued');
    await writeFile(join(dir, 'release'), 'go');
    await runtime.idle();
    const [first, cancelled, last] = await Promise.all(ids.map(readTask));
    assert.equal(cancelled.startedAt, undefined);
    assert.equal(first.status, 'completed');
    assert.equal(last.status, 'completed');
    assert.ok(last.startedAt >= Date.parse(first.updatedAt));
    await runtime.close();
    const notices = [];
    messages.length = 0;
    runtime = new Runtime({ current: 'demo', main: 'claude', agents: ['codex'], workspaces: { demo: dir } },
      async (chat, text) => { messages.push({ chat, text }); }, undefined,
      async (chat, text) => { notices.push({ chat, text }); });
    await runtime.receive({ id: 'direct', chat: 'original-chat', text: 'start task' });
    await runtime.idle();
    assert.deepEqual(messages, [{ chat: 'original-chat', text: '[demo] ack' }]);
    assert.equal(notices.length, 2);
    assert.ok(notices.every(notice => notice.chat === 'original-chat'));
    assert.match(notices[0].text, /已受理任务 [a-f0-9-]+/);
    const task = notices[0].text.match(/已受理任务 ([a-f0-9-]+)/)[1];
    assert.ok(notices[1].text.includes(`任务 ${task}：执行器已退出`));
    const record = JSON.parse(execFileSync(process.execPath, ['dist/cli.js', 'task', task], { encoding: 'utf8' }));
    assert.equal(record.workspace, 'demo');
    assert.equal(record.status, 'completed');
    assert.equal(record.agent, 'codex');
    assert.equal(record.task, undefined);
    await writeFile(join(state, 'tasks', `${task}.json`), JSON.stringify({ ...record, status: 'running' }));
    assert.equal(JSON.parse(execFileSync(process.execPath, ['dist/cli.js', 'task', task], { encoding: 'utf8' })).status, 'unknown');

  } finally {
    if (runtime) {
      await writeFile(join(dir, 'release'), 'go');
      await runtime.close();
    }
    process.env = before;
    await rm(dir, { recursive: true });
  }
});

const dockerSmoke = process.env.RIG_DOCKER_TEST === '1';
test('dispatches into a real Docker container and returns shared output', { skip: !dockerSmoke, timeout: 120000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-docker-'));
  const before = { ...process.env };
  const name = `docker-smoke-${process.pid}`;
  const root = join(dir, 'workspace');
  const stateRoot = join(dir, 'state');
  const containerName = `rig-${name}`;
  const dockerCommand = (args) => execFileSync('docker', args, { stdio: 'pipe', timeout: 60000 });
  try {
    await mkdir(join(root, '.rig'), { recursive: true });
    await mkdir(join(root, 'code'));
    await mkdir(join(root, 'dev'));
    await writeFile(join(root, 'dev', 'host-only'), 'host only');
    await writeFile(join(root, 'code', 'README.md'), 'READONLY_FIXTURE\n');
    await writeFile(join(root, '.rig', 'Dockerfile'), `FROM alpine:3
RUN <<'INSTALL'
cat >/usr/local/bin/codex <<'AGENT'
#!/bin/sh
input=$(cat)
if [ "$input" = "Reply exactly RIG_OK without tools." ]; then
  reply=RIG_OK
elif printf '%s' "$input" | grep -q 'Use a tool to read /tmp/rig-tool-probe-'; then
  file=$(printf '%s' "$input" | cut -d' ' -f6 | sed 's/[.]$//')
  if [ -e /tmp/fixture-block-tools ]; then
    reply='bwrap: No permissions to create a new namespace'
  else
    reply=$(cat "$file") || exit 1
  fi
elif printf '%s' "$input" | grep -q '禁止修改文件'; then
  reply=$(cat /workspace/README.md)
elif printf '%s' "$input" | grep -q 'executor failure'; then
  echo '{"type":"item.completed","item":{"type":"command_execution","aggregated_output":"bwrap: No permissions to create a new namespace"}}'
  reply='Source analysis unavailable'
else
  test ! -e /workspace/dev/host-only || exit 1
  reply=RIG_DOCKER_OK
  echo "$reply" > /workspace/marker.txt
fi
echo '{"type":"thread.started","thread_id":"docker-demo"}'
printf '{"type":"item.completed","item":{"type":"agent_message","text":"%s"}}\\n' "$reply"
AGENT
chmod +x /usr/local/bin/codex
INSTALL
`);
    await writeFile(join(root, '.rig', 'sandbox.json'), JSON.stringify({ version: 1, dockerfile: '.rig/Dockerfile' }));
    await writeFile(join(dir, 'claude'), mainAgent, { mode: 0o700 });
    const env = { ...before, RIG_HOME: stateRoot, PATH: `${dir}${delimiter}${before.PATH}` };
    const rig = (...args) => execFileSync(process.execPath, ['dist/cli.js', ...args], { env, encoding: 'utf8', timeout: 90000 });
    rig('workspace', 'add', name, root);
    const configPath = join(stateRoot, 'config.json');
    const settings = JSON.parse(await readFile(configPath, 'utf8'));
    await writeFile(configPath, JSON.stringify({ ...settings, main: 'claude', agents: ['claude', 'codex'] }));
    rig('workspace', 'activate');
    await writeFile(join(root, 'dev', 'app.json'), JSON.stringify({ cwd: 'code', start: ['touch', 'app-started'], stop: ['true'], health: ['test', '-f', 'app-started'] }));
    rig('workspace', 'app-activate');
    rig('workspace', 'start');
    await assert.rejects(readFile(join(root, 'code', 'app-started')), { code: 'ENOENT' });
    rig('workspace', 'app-start');
    assert.equal(await readFile(join(root, 'code', 'app-started'), 'utf8'), '');
    assert.match(rig('ask', 'source status'), /ready:idle/);
    await writeFile(configPath, JSON.stringify({ ...settings, main: 'claude', agents: ['codex'] }));
    assert.match(rig('workspace', 'doctor', name, '--tools'), /工具执行通过/);
    const probeFiles = () => dockerCommand(['exec', containerName, 'sh', '-c', "find /tmp -maxdepth 1 -name 'rig-tool-probe-*'"]).toString('utf8').trim();
    assert.equal(probeFiles(), '');
    dockerCommand(['exec', containerName, 'touch', '/tmp/fixture-block-tools']);
    assert.throws(() => rig('workspace', 'doctor', name, '--tools'), error => {
      assert.equal(error.status, 1);
      assert.match(error.stdout, /codex 容器内无头调用成功/);
      assert.match(error.stderr, /工具执行被 bwrap 命名空间权限阻断/);
      return true;
    });
    assert.equal(probeFiles(), '');
    assert.match(rig('ask', 'source status'), /unverified:idle/);
    assert.throws(() => rig('ask', 'docker smoke'), /工具验证未通过/);
    assert.throws(() => rig('workspace', 'doctor', name), /工具执行被 bwrap/);
    dockerCommand(['exec', containerName, 'rm', '/tmp/fixture-block-tools']);
    assert.match(rig('workspace', 'doctor', name, '--tools'), /工具执行通过/);
    assert.throws(() => rig('ask', 'legacy mode'), /dispatch 不再支持 mode/);
    assert.match(rig('ask', 'executor failure'), /状态：blocked.*Source analysis unavailable/);
    assert.match(rig('ask', '只读分析项目结构'), /只读任务已受理[\s\S]*READONLY_FIXTURE/);
    assert.equal(await readFile(join(root, 'code', 'README.md'), 'utf8'), 'READONLY_FIXTURE\n');
    await assert.rejects(readFile(join(root, 'code', 'marker.txt')), {code: 'ENOENT'});
    assert.match(rig('ask', 'docker smoke'), /RIG_DOCKER_OK/);
    assert.equal((await readFile(join(root, 'code', 'marker.txt'), 'utf8')).trim(), 'RIG_DOCKER_OK');
    const activeDockerfile = join(stateRoot, 'workspaces', name, 'Dockerfile');
    const originalDockerfile = await readFile(activeDockerfile, 'utf8');
    await writeFile(activeDockerfile, originalDockerfile + '\n# changed after image build\n');
    assert.throws(() => rig('workspace', 'start'), /Dockerfile 与镜像不一致/);
    assert.match(rig('ask', 'source status'), /environment_stale:idle/);
    assert.throws(() => rig('ask', 'docker smoke'), /Dockerfile 与镜像不一致/);
    assert.match(dockerCommand(['inspect', '-f', '{{.State.Running}}', containerName]).toString(), /true/);
    await writeFile(activeDockerfile, originalDockerfile);
    rig('workspace', 'stop');
    assert.match(rig('ask', 'source status'), /not_running:idle/);
    dockerCommand(['rm', containerName]);
    dockerCommand(['run', '-d', '--name', containerName, 'alpine:3', 'sleep', '60']);
    assert.match(rig('ask', 'source status'), /environment_stale:idle/);
    assert.throws(() => rig('ask', 'docker smoke'), /容器使用的镜像不是当前工作区镜像/);
  } finally {
    try { dockerCommand(['stop', containerName]); } catch {}
    try { dockerCommand(['rm', containerName]); } catch {}
    try { dockerCommand(['image', 'rm', `${containerName}:dev`]); } catch {}
    await rm(dir, { recursive: true });
  }
});

test('startup auto-starts an existing sandbox without confirmation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-startup-'));
  const before = { ...process.env };
  let runtime;
  try {
    process.env.RIG_HOME = join(dir, 'state');
    process.env.PATH = `${dir}${delimiter}${before.PATH}`;
    await writeFile(join(dir, 'docker'), '#!/bin/sh\n[ "$1" = inspect ] || exit 99\necho false\n', { mode: 0o700 });
    const { Runtime } = await import('../dist/runtime/index.js');
    const { stateDir } = await import('../dist/sandbox/index.js');
    const state = stateDir({ name: 'startup-test', root: dir });
    await mkdir(state, { recursive: true });
    await writeFile(join(state, 'sandbox.json'), '{"version":1,"dockerfile":"Dockerfile"}');
    const sent = [];
    runtime = new Runtime({ current: 'startup-test', agents: [], workspaces: { 'startup-test': dir, other: dir } },
      async (chat, text) => { sent.push({ chat, text }); });
    await runtime.connected('owner');
    await runtime.connected('owner');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(sent.some(message => message.text.includes('回复「确认」')), false);
    assert.equal(sent.some(message => message.text.includes('正在准备已启用的沙盒配置')), true);
    await rm(state, { recursive: true });
  } finally {
    await runtime?.close();
    process.env = before;
    await rm(dir, { recursive: true });
  }
});
