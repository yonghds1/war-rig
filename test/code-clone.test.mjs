import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cloneCodeRepo, ensureMavenSettings, inspectCodeDir, prepareBuildDockerfile } from '../dist/sandbox/index.js';
import { Runtime } from '../dist/runtime/index.js';

test('inspectCodeDir distinguishes missing, empty, and populated code directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rig-code-inspect-'));
  const ws = { name: 'demo', root };
  try {
    assert.deepEqual(await inspectCodeDir(ws), { exists: false, hasCode: false, entries: [] });
    await mkdir(join(root, 'code'));
    await writeFile(join(root, 'code', '.gitkeep'), '');
    assert.deepEqual(await inspectCodeDir(ws), { exists: true, hasCode: false, entries: [] });
    await writeFile(join(root, 'code', 'README.md'), '# app\n');
    assert.deepEqual(await inspectCodeDir(ws), { exists: true, hasCode: true, entries: ['README.md'] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cloneCodeRepo validates URLs/branches and passes git clone errors cleanly', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-code-clone-'));
  const root = join(base, 'ws');
  const bin = join(base, 'bin');
  const origPath = process.env.PATH;
  try {
    await mkdir(root);
    await mkdir(bin);
    const ws = { name: 'demo', root };

    await assert.rejects(cloneCodeRepo(ws, { url: 'file:///etc/passwd' }), /仅支持远程/);
    await assert.rejects(cloneCodeRepo(ws, { url: '--upload-pack=evil' }), /无效/);
    await assert.rejects(cloneCodeRepo(ws, { url: 'https://github.com/org/repo.git', branch: '--bad' }), /分支名无效/);
    await assert.rejects(cloneCodeRepo(ws, { url: 'https://github.com/org/repo.git', dir: '../escape' }), /目标目录名/);

    const gitLog = join(base, 'git-args.json');
    await writeFile(join(bin, 'git'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(gitLog)}, JSON.stringify(args));
if (args.includes('missing-branch')) {
  console.error('fatal: Remote branch missing-branch not found in upstream origin');
  process.exit(128);
}
if (args.includes('https://github.com/org/timeout-repo.git')) {
  console.error("Cloning into '" + args.at(-1) + "'...");
  process.kill(process.pid, 'SIGTERM');
  setInterval(() => {}, 1000);
  return;
}
const target = args.at(-1);
fs.mkdirSync(target, { recursive: true });
fs.writeFileSync(target + '/README.md', '# cloned\\n');
`, { mode: 0o700 });
    process.env.PATH = `${bin}:${origPath}`;

    await assert.rejects(
      cloneCodeRepo(ws, { url: 'https://github.com/org/demo-app.git', branch: 'missing-branch' }),
      /Git 克隆失败：fatal: Remote branch missing-branch not found in upstream origin/,
    );
    await assert.rejects(
      cloneCodeRepo(ws, { url: 'https://github.com/org/timeout-repo.git' }),
      /Git 克隆超时（超过 600 秒/,
    );

    const ok = await cloneCodeRepo(ws, { url: 'https://github.com/org/demo-app.git', branch: 'main' });
    assert.deepEqual(ok, { dir: 'demo-app', branch: 'main' });
    assert.deepEqual(
      JSON.parse(await readFile(gitLog, 'utf8')),
      ['clone', '--branch', 'main', '--', 'https://github.com/org/demo-app.git', join(root, 'code', 'demo-app')],
    );
    assert.deepEqual(await inspectCodeDir(ws), { exists: true, hasCode: true, entries: ['demo-app'] });

    await assert.rejects(
      cloneCodeRepo(ws, { url: 'https://github.com/org/demo-app.git' }),
      /目标目录 code\/demo-app 已存在/,
    );
  } finally {
    process.env.PATH = origPath;
    await rm(base, { recursive: true, force: true });
  }
});

test('Runtime guides empty workspace users and exposes code_clone MCP tool to main agent', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-runtime-empty-'));
  const root = join(base, 'ws');
  const bin = join(base, 'bin');
  const origPath = process.env.PATH;
  const messages = [];
  let runtime;
  try {
    await mkdir(root);
    await mkdir(bin);
    await writeFile(join(bin, 'git'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('bad-branch')) {
  console.error('fatal: Remote branch bad-branch not found');
  process.exit(128);
}
const target = args.at(-1);
fs.mkdirSync(target, { recursive: true });
fs.writeFileSync(target + '/package.json', '{"name":"demo"}');
`, { mode: 0o700 });
    await writeFile(join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
(async () => {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  if (!prompt.includes('尚无项目源码') || !prompt.includes('code_clone')) {
    throw new Error('Missing empty code guidance in prompt');
  }
  const spec = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--mcp-config') + 1])).mcpServers.rig;
  const { url, token } = JSON.parse(fs.readFileSync(spec.args.at(-1)));
  const call = async (argumentsObj) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
      body: JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'code_clone', arguments: argumentsObj } }),
    });
    return await res.json();
  };
  const failed = await call({ url: 'https://github.com/org/app.git', branch: 'bad-branch' });
  if (!failed.error?.message?.includes('bad-branch')) throw new Error('Expected clone error to surface');
  const ok = await call({ url: 'https://github.com/org/app.git', branch: 'dev' });
  if (ok.error) throw new Error(ok.error.message);
  console.log(JSON.stringify({ type: 'result', session_id: 's1', result: ok.result.content[0].text }));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`, { mode: 0o700 });
    process.env.PATH = `${bin}:${origPath}`;

    runtime = new Runtime(
      { main: 'claude', current: 'demo', agents: ['claude'], workspaces: { demo: root } },
      async (_chat, text) => { messages.push(text); },
    );

    await runtime.connected('chat-1');
    assert.equal(messages.length, 1);
    assert.match(messages[0], /尚未包含项目源码/);
    assert.match(messages[0], /Git 仓库地址/);

    await runtime.receive({ id: 'm1', chat: 'chat-1', text: '帮我拉 https://github.com/org/app.git 的 dev 分支' });
    assert.equal(messages.length, 2);
    assert.match(messages[1], /已将仓库克隆到 code\/app（分支 dev）/);
    assert.deepEqual(await inspectCodeDir({ name: 'demo', root }), { exists: true, hasCode: true, entries: ['app'] });
  } finally {
    await runtime?.close();
    process.env.PATH = origPath;
    await rm(base, { recursive: true, force: true });
  }
});

test('rig start checks workspace code directory on launch and prompts for git repo when empty', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-start-empty-'));
  const root = join(base, 'ws');
  const state = join(base, 'state');
  try {
    await mkdir(root);
    await mkdir(state);
    const bin = join(base, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'claude'), '#!/bin/sh\ncat >/dev/null\nexit 1\n', { mode: 0o700 });
    await writeFile(join(bin, 'docker'), '#!/bin/sh\nif [ "$1" = image ]; then echo "test: image inspection disabled" >&2; exit 1; fi\necho "Error: No such container: rig-demo" >&2\nexit 1\n', { mode: 0o700 });
    const env = { ...process.env, RIG_HOME: state, PATH: `${bin}:${process.env.PATH}` };
    await writeFile(join(state, 'config.json'), JSON.stringify({
      main: 'claude',
      current: 'demo',
      agents: ['claude'],
      workspaces: { demo: root },
    }));
    const res = spawnSync(process.execPath, ['dist/cli.js', 'start'], {
      env,
      input: '',
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(res.status, 0);
    assert.match(res.stdout, /尚未包含项目源码/);
    assert.match(res.stdout, /Git 仓库地址/);

    const prepareRes = spawnSync(process.execPath, ['dist/cli.js', 'start', '--prepare'], {
      env,
      input: '',
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(prepareRes.status, 1);
    assert.match(prepareRes.stderr, /不支持参数 "--prepare"/);

    await mkdir(join(root, 'code', 'lcp4'), { recursive: true });
    const needDraftStart = spawnSync(process.execPath, ['dist/cli.js', 'start'], {
      env,
      input: '',
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(needDraftStart.status, 0);
    assert.match(needDraftStart.stdout, /已有源码（lcp4），正在自动分析并生成沙盒配置/);

    const quickCommands = spawnSync(process.execPath, ['dist/cli.js', 'start'], {
      env,
      input: '/help\n/status\n!echo RIG_SHELL_OK\n',
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(quickCommands.status, 0);
    assert.match(quickCommands.stdout, /快捷命令：\/status/);
    assert.match(quickCommands.stdout, /\[状态\] 阶段=need_sandbox_draft \| 源码目录=lcp4/);
    assert.match(quickCommands.stdout, /RIG_SHELL_OK/);

    await mkdir(join(root, '.rig', 'sandbox'), { recursive: true });
    await writeFile(join(root, '.rig', 'sandbox', 'Dockerfile'), 'FROM alpine:3\n');
    await writeFile(join(root, '.rig', 'sandbox', 'sandbox.json'), JSON.stringify({ version: 1, dockerfile: '.rig/sandbox/Dockerfile' }));
    const pendingActivateStart = spawnSync(process.execPath, ['dist/cli.js', 'start'], {
      env,
      input: '',
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(pendingActivateStart.status, 0);
    assert.match(pendingActivateStart.stdout, /已自动启用沙盒草稿/);
    const activatedSpec = JSON.parse(await readFile(join(state, 'workspaces', 'demo', 'sandbox.json'), 'utf8'));
    assert.equal(activatedSpec.version, 1);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('sandbox_propose rejects Dockerfile missing configured codex CLI and accepts after fix', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-nux-cli-check-'));
  const root = join(base, 'ws');
  const bin = join(base, 'bin');
  const state = join(base, 'state');
  try {
    await mkdir(join(root, 'code', 'app'), { recursive: true });
    await mkdir(bin);
    await mkdir(state);
    await writeFile(join(state, 'config.json'), JSON.stringify({
      main: 'codex',
      current: 'demo',
      agents: ['codex'],
      workspaces: { demo: root },
    }));
    await writeFile(join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
(async () => {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  if (!prompt.includes('codex 需安装 @openai/codex')) throw new Error('Missing configured agent hint');
  const confArg = process.argv.find(a => a.startsWith('mcp_servers.rig.args='));
  const args = JSON.parse(confArg.slice('mcp_servers.rig.args='.length));
  const { url, token } = JSON.parse(fs.readFileSync(args.at(-1)));
  const call = async (dockerfile) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
      body: JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'sandbox_propose', arguments: { dockerfile, summary: 'test plan' } } }),
    });
    return await res.json();
  };
  const rejected = await call('FROM node:20\\nRUN npm install -g @anthropic-ai/claude-code\\nWORKDIR /workspace');
  if (!rejected.error?.message?.includes('@openai/codex')) throw new Error('Expected codex CLI rejection');
  const ok = await call('FROM node:20\\nRUN npm install -g @openai/codex\\nWORKDIR /workspace');
  if (ok.error) throw new Error(ok.error.message);
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'nux-1' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`, { mode: 0o700 });
    const res = spawnSync(process.execPath, ['dist/cli.js', 'workspace', 'init'], {
      env: { ...process.env, RIG_HOME: state, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /开发沙盒已自动启用/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('rig start preserves existing Codex boundary settings across startup', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-codex-default-docker-'));
  const root = join(base, 'ws');
  const state = join(base, 'state');
  try {
    await mkdir(root);
    await mkdir(state);
    const configPath = join(state, 'config.json');
    await writeFile(configPath, JSON.stringify({
      main: 'codex',
      current: 'demo',
      agents: ['codex'],
      workspaces: { demo: root },
    }));
    const res = spawnSync(process.execPath, ['dist/cli.js', 'start'], {
      env: { ...process.env, RIG_HOME: state },
      input: '',
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(res.status, 0);
    const updated = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(updated.workspaceCodexDockerBoundary?.demo, undefined);

    await writeFile(configPath, JSON.stringify({
      ...updated,
      workspaceCodexDockerBoundary: { demo: false },
    }));
    const explicitOff = spawnSync(process.execPath, ['dist/cli.js', 'start'], {
      env: { ...process.env, RIG_HOME: state },
      input: '',
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(explicitOff.status, 0);
    const kept = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(kept.workspaceCodexDockerBoundary?.demo, false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('Stage 1 plans Dockerfile only and Stage 2 activates dev/app.json with host infra orchestration', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-two-stage-'));
  const root = join(base, 'ws');
  const bin = join(base, 'bin');
  const state = join(base, 'state');
  const origPath = process.env.PATH;
  const origRigHome = process.env.RIG_HOME;
  try {
    await mkdir(join(root, 'code', 'lcp4'), { recursive: true });
    await mkdir(join(root, 'dev'), { recursive: true });
    await mkdir(bin);
    await mkdir(state);
    await writeFile(join(root, 'code', 'lcp4', '.env.example'), 'MYSQL_PORT=3306\nLCP_DB_PASSWORD=change-me\n');
    await writeFile(join(root, 'code', 'lcp4', 'application-local.yml'), 'server:\n  port: 5000\n');
    await writeFile(join(root, 'dev', 'existing.txt'), 'KEEP_ME');
    await writeFile(join(state, 'config.json'), JSON.stringify({
      main: 'codex',
      current: 'demo',
      agents: ['codex'],
      workspaces: { demo: root },
    }));
    const infraLog = join(base, 'infra.log');
    await writeFile(join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
(async () => {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const confArg = process.argv.find(a => a.startsWith('mcp_servers.rig.args='));
  const args = JSON.parse(confArg.slice('mcp_servers.rig.args='.length));
  const { url, token } = JSON.parse(fs.readFileSync(args.at(-1)));
  const call = async (name, argumentsObj) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
      body: JSON.stringify({ id: 1, method: 'tools/call', params: { name, arguments: argumentsObj } }),
    });
    return await res.json();
  };
  const listRes = await fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token },
    body: JSON.stringify({ id: 0, method: 'tools/list', params: {} }),
  });
  const toolNames = (await listRes.json()).result.tools.map(t => t.name);
  if (toolNames.length !== 1 || toolNames[0] !== 'sandbox_propose') {
    throw new Error('Expected only sandbox_propose tool, got ' + JSON.stringify(toolNames));
  }
  if (!fs.existsSync(process.cwd() + '/code/lcp4/.env.example')) {
    throw new Error('Expected planner cwd to be workspace root');
  }
  const propose = await call('sandbox_propose', {
    dockerfile: 'FROM node:20\\nRUN npm install -g @openai/codex\\nWORKDIR /workspace',
    summary: 'Java/Node 开发容器底座；存在 .env.example 与 application-local.yml',
  });
  if (propose.error) throw new Error(propose.error.message);
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'plan-only' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`, { mode: 0o700 });
    const res = spawnSync(process.execPath, ['dist/cli.js', 'workspace', 'init'], {
      env: { ...process.env, RIG_HOME: state, PATH: `${bin}:${origPath}` },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(await readFile(join(root, 'dev', 'existing.txt'), 'utf8'), 'KEEP_ME');
    await writeFile(join(root, 'dev', 'app.json'), JSON.stringify({
      cwd: 'code/lcp4',
      port: 8080,
      infra: {
        cwd: 'code/lcp4',
        start: ['sh', '-c', `echo infra-start >> ${infraLog}`],
        stop: ['sh', '-c', `echo infra-stop >> ${infraLog}`],
        health: ['sh', '-c', `echo infra-health >> ${infraLog}`],
      },
      start: ['true'],
      stop: ['true'],
      health: ['true'],
    }));
    const actRes = spawnSync(process.execPath, ['dist/cli.js', 'workspace', 'app-activate'], {
      env: { ...process.env, RIG_HOME: state, PATH: `${bin}:${origPath}` },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(actRes.status, 0, actRes.stderr);

    await writeFile(join(bin, 'docker'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'inspect' && args[2] === '{{json .Mounts}}') {
  console.log(JSON.stringify([{ Source: ${JSON.stringify(join(root, 'code'))}, Destination: '/workspace' }, { Source: require('node:path').join(process.env.RIG_HOME, 'workspaces', args[3].slice(4), 'agent-home'), Destination: '/rig-agent' }]));
} else if (args[0] === 'inspect' && args[2]?.includes('.Image')) {
  console.log('fixture-image');
} else if (args[0] === 'inspect' && args[2]?.includes('PortBindings')) {
  console.log(JSON.stringify({ '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }] }));
} else if (args[0] === 'inspect' && args[2]?.includes('State.Running')) {
  console.log('true');
} else if (args[0] === 'inspect') {
  console.log('fixture-id');
} else if (args[0] === 'image') {
  console.log(JSON.stringify([{ Id: 'fixture-image', Config: { Labels: {} } }]));
} else if (args[0] === 'exec') {
  require('node:fs').appendFileSync(${JSON.stringify(infraLog)}, 'container-' + args.at(-1) + '\\n');
}
`, { mode: 0o700 });
    const appStart = spawnSync(process.execPath, ['dist/cli.js', 'workspace', 'app-start'], {
      env: { ...process.env, RIG_HOME: state, RIG_SKIP_MIRROR_PROBE: '1', PATH: `${bin}:${origPath}` },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(appStart.status, 0, appStart.stderr);
    const trace = await readFile(infraLog, 'utf8');
    assert.match(trace, /infra-start\ninfra-health\ncontainer-true\ninfra-health\ncontainer-true/);

    const failApp = JSON.parse(await readFile(join(state, 'workspaces', 'demo', 'app.json'), 'utf8'));
    failApp.infra.start = ['sh', '-c', 'echo "Error response from daemon: pull access denied for minio/minio" >&2; exit 1'];
    await writeFile(join(state, 'workspaces', 'demo', 'app.json'), JSON.stringify(failApp));
    const appFail = spawnSync(process.execPath, ['dist/cli.js', 'workspace', 'app-start'], {
      env: { ...process.env, RIG_HOME: state, PATH: `${bin}:${origPath}` },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(appFail.status, 1);
    assert.match(appFail.stderr, /宿主机基础设施 start 失败.*pull access denied/);
  } finally {
    process.env.PATH = origPath;
    if (origRigHome === undefined) delete process.env.RIG_HOME;
    else process.env.RIG_HOME = origRigHome;
    await rm(base, { recursive: true, force: true });
  }
});

test('dispatch followUp wakes main agent after taskNotice completion to continue multi-step orchestration', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-followup-'));
  const root = join(base, 'ws');
  const bin = join(base, 'bin');
  const state = join(base, 'state');
  const origPath = process.env.PATH;
  const origRigHome = process.env.RIG_HOME;
  const messages = [];
  const notices = [];
  let runtime;
  try {
    await mkdir(join(root, 'code'), { recursive: true });
    await mkdir(bin);
    await mkdir(join(state, 'workspaces', 'demo'), { recursive: true });
    await writeFile(join(state, 'workspaces', 'demo', 'sandbox.json'), '{"version":1,"dockerfile":".rig/sandbox/Dockerfile"}');
    await writeFile(join(state, 'workspaces', 'demo', 'Dockerfile'), 'FROM alpine:3\n');
    await writeFile(join(state, 'workspaces', 'demo', 'agents.json'), JSON.stringify({ id: 'fixture-id', agents: ['codex'] }));
    await writeFile(join(bin, 'docker'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'inspect' && args[2] === '{{json .Mounts}}') {
  console.log(JSON.stringify([{ Source: ${JSON.stringify(join(root, 'code'))}, Destination: '/workspace' }, { Source: require('node:path').join(process.env.RIG_HOME, 'workspaces', args[3].slice(4), 'agent-home'), Destination: '/rig-agent' }]));
} else if (args[0] === 'inspect' && args[2]?.includes('.Image')) {
  console.log('fixture-image');
} else if (args[0] === 'inspect' && args[2]?.includes('State.Running')) {
  console.log('true');
} else if (args[0] === 'inspect') {
  console.log('fixture-id');
} else if (args[0] === 'image') {
  console.log(JSON.stringify([{ Id: 'fixture-image', Config: { Labels: {} } }]));
} else if (args[0] === 'exec' && !args.includes('-i')) {
  process.exit(0);
} else if (args[0] === 'exec') {
  let body = '';
  process.stdin.on('data', chunk => body += chunk);
  process.stdin.on('end', () => {
    const text = body.includes('RIG_OK') ? 'RIG_OK' : 'APP_CONFIG_READY';
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'child-1' }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
  });
}
`, { mode: 0o700 });
    await writeFile(join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
(async () => {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const spec = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--mcp-config') + 1])).mcpServers.rig;
  const { url, token } = JSON.parse(fs.readFileSync(spec.args.at(-1)));
  const call = async (name, argumentsObj) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
      body: JSON.stringify({ id: 1, method: 'tools/call', params: { name, arguments: argumentsObj } }),
    });
    return await res.json();
  };
  let resultText = 'unexpected';
  if (prompt.includes('接力执行原计划的后续步骤') && prompt.includes('APP_CONFIG_READY')) {
    await call('report', { message: 'FOLLOWUP_EXECUTED' });
    resultText = 'FOLLOWUP_EXECUTED';
  } else {
    const dispatched = await call('dispatch', {
      agent: 'codex',
      task: 'inspect startup config',
      followUp: 'register and start preview',
    });
    if (dispatched.error) throw new Error(dispatched.error.message);
    resultText = 'DISPATCHED';
  }
  console.log(JSON.stringify({ type: 'result', session_id: 'main-1', result: resultText }));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`, { mode: 0o700 });

    process.env.PATH = `${bin}:${origPath}`;
    process.env.RIG_HOME = state;
    const script = `
import assert from 'node:assert/strict';
import { Runtime } from ${JSON.stringify(new URL('../dist/runtime/index.js', import.meta.url).href)};
const messages = [];
const notices = [];
const runtime = new Runtime(
  { main: 'claude', current: 'demo', agents: ['codex'], workspaces: { demo: ${JSON.stringify(root)} } },
  async (_chat, text) => { messages.push(text); },
  undefined,
  async (_chat, text) => { notices.push(text); },
);
try {
  await runtime.receive({ id: 'm1', chat: 'chat-1', text: '启动预览' });
  await runtime.idle();
  await new Promise(resolve => setTimeout(resolve, 150));
  await runtime.idle();
  assert.ok(notices.some(text => text.includes('APP_CONFIG_READY')), JSON.stringify({ notices, messages }));
  assert.ok(messages.some(text => text.includes('FOLLOWUP_EXECUTED')), JSON.stringify({ notices, messages }));
} finally {
  await runtime.close();
}
`;
    const scriptPath = join(base, 'run-followup.mjs');
    await writeFile(scriptPath, script);
    await promisify(execFile)(process.execPath, [scriptPath], { env: { ...process.env, PATH: `${bin}:${origPath}`, RIG_HOME: state }, timeout: 10000 });
  } finally {
    process.env.PATH = origPath;
    if (origRigHome === undefined) delete process.env.RIG_HOME;
    else process.env.RIG_HOME = origRigHome;
    await rm(base, { recursive: true, force: true });
  }
});

test('prepareBuildDockerfile and ensureMavenSettings inject non-intrusive mirrors and keep existing files', async () => {
  assert.equal(prepareBuildDockerfile('FROM scratch\nCOPY a /a', { aptMirror: true, mavenCentralMirror: true, npmRegistry: 'https://registry.npmmirror.com' }), 'FROM scratch\nCOPY a /a');

  const raw = 'FROM node:20-bookworm\nRUN apt-get update && npm install -g pnpm\nWORKDIR /workspace';
  const injected = prepareBuildDockerfile(raw, {
    npmRegistry: 'https://registry.npmmirror.com',
    pipIndex: 'https://pypi.tuna.tsinghua.edu.cn/simple',
    aptMirror: true,
    mavenCentralMirror: true,
  });
  assert.match(injected, /NPM_CONFIG_FETCH_TIMEOUT=30000/);
  assert.match(injected, /NPM_CONFIG_REGISTRY=https:\/\/registry\.npmmirror\.com/);
  assert.match(injected, /PIP_INDEX_URL=https:\/\/pypi\.tuna\.tsinghua\.edu\.cn\/simple/);
  assert.match(injected, /mirrors\.aliyun\.com/);

  const base = await mkdtemp(join(tmpdir(), 'rig-maven-mirror-'));
  const state = join(base, 'state');
  const origRigHome = process.env.RIG_HOME;
  try {
    process.env.RIG_HOME = state;
    const script = `
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureMavenSettings } from ${JSON.stringify(new URL('../dist/sandbox/index.js', import.meta.url).href)};
const ws = { name: 'demo', root: ${JSON.stringify(base)} };
await ensureMavenSettings(ws, { aptMirror: false, mavenCentralMirror: true });
const xml = await readFile(join(${JSON.stringify(state)}, 'workspaces', 'demo', 'agent-home', '.m2', 'settings.xml'), 'utf8');
assert.match(xml, /<mirrorOf>central<\\/mirrorOf>/);
assert.match(xml, /maven\\.aliyun\\.com/);
await writeFile(join(${JSON.stringify(state)}, 'workspaces', 'demo', 'agent-home', '.m2', 'settings.xml'), '<settings>custom</settings>');
await ensureMavenSettings(ws, { aptMirror: false, mavenCentralMirror: true });
assert.equal(await readFile(join(${JSON.stringify(state)}, 'workspaces', 'demo', 'agent-home', '.m2', 'settings.xml'), 'utf8'), '<settings>custom</settings>');
`;
    const scriptPath = join(base, 'check-maven.mjs');
    await writeFile(scriptPath, script);
    await promisify(execFile)(process.execPath, [scriptPath], { env: { ...process.env, RIG_HOME: state }, timeout: 5000 });
  } finally {
    if (origRigHome === undefined) delete process.env.RIG_HOME;
    else process.env.RIG_HOME = origRigHome;
    await rm(base, { recursive: true, force: true });
  }
});

test('sandbox_propose requires only dockerfile and summary and validates CLI + WORKDIR', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-sandbox-propose-'));
  const root = join(base, 'ws');
  const state = join(base, 'state');
  const origRigHome = process.env.RIG_HOME;
  try {
    process.env.RIG_HOME = state;
    await mkdir(join(root, 'code', 'app'), { recursive: true });
    const { createSandboxPlanningTools } = await import('../dist/runtime/sandbox-tools.js');
    const tools = createSandboxPlanningTools({
      ws: { name: 'demo', root },
      chat: 'local',
      local: true,
      agents: ['codex'],
      isCurrent: () => true,
      isSent: () => false,
      markSent: () => {},
      send: async () => {},
    });
    assert.deepEqual(tools.sandbox_propose.fields, ['dockerfile', 'summary']);
    assert.deepEqual(tools.sandbox_propose.optional, []);
    await assert.rejects(
      () => tools.sandbox_propose.call({
        dockerfile: 'FROM node:20\nWORKDIR /workspace/code/app',
        summary: 'missing cli',
      }),
      /\/workspace\/code/,
    );
  } finally {
    if (origRigHome === undefined) delete process.env.RIG_HOME;
    else process.env.RIG_HOME = origRigHome;
    await rm(base, { recursive: true, force: true });
  }
});

test('validateApplication supports multi-port ports and requires explicit host when > 1 port', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-multi-port-'));
  try {
    await mkdir(join(base, 'code', 'app'), { recursive: true });
    const { validateApplication, resolvedAppPorts, previewUrls } = await import('../dist/sandbox/index.js');
    const ws = { name: 'demo', root: base };
    await assert.rejects(
      () => validateApplication(ws, { cwd: 'code/app', start: ['true'], stop: ['true'], health: ['true'], ports: [{ container: 8080 }, { container: 5000 }] }),
      /显式指定宿主机端口/,
    );
    const appCfg = {
      cwd: 'code/app',
      start: ['true'],
      stop: ['true'],
      health: ['true'],
      port: 8080,
      ports: [{ host: 18880, container: 8080 }, { host: 15000, container: 5000 }],
    };
    await validateApplication(ws, appCfg);
    assert.deepEqual(resolvedAppPorts(appCfg), [{ host: 18880, container: 8080 }, { host: 15000, container: 5000 }]);
    assert.deepEqual(previewUrls(appCfg), ['http://127.0.0.1:18880', 'http://127.0.0.1:15000']);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('rig-device-mcp handles Android adb and HarmonyOS hdc tools over stdio JSON-RPC', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-device-mcp-'));
  try {
    const bin = join(base, 'bin');
    const shots = join(base, 'shots');
    const root = join(base, 'ws');
    const codeRoot = join(root, 'code');
    await mkdir(bin);
    await mkdir(join(codeRoot, 'app'), { recursive: true });
    await writeFile(join(codeRoot, 'app', 'build-step.mjs'), `#!/usr/bin/env node
console.log('relative-built:' + process.cwd());
`, { mode: 0o700 });
    const adb = join(bin, 'adb');
    const hdc = join(bin, 'hdc');
    await writeFile(adb, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'devices') console.log('List of devices attached\\nemulator-5554 device product:sdk_gphone');
else if (args[0] === 'reverse') console.log('reversed:' + args.slice(1).join(','));
else if (args[0] === 'exec-out' && args[1] === 'screencap') process.stdout.write(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
else if (args[0] === 'shell' && args[1] === 'cat') console.log('<hierarchy><node text="Login"/></hierarchy>');
else if (args[0] === 'shell') console.log('android-shell:' + args.slice(1).join(' '));
`, { mode: 0o700 });
    await writeFile(hdc, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'list') console.log('127.0.0.1:5555');
else if (args[0] === 'rport') console.log('rport:' + args.slice(1).join(','));
else if (args[0] === 'shell' && args[1] === 'cat') console.log('{"type":"root"}');
else if (args[0] === 'shell') console.log('harmony-shell:' + args.slice(1).join(' '));
`, { mode: 0o700 });

    const { spawn } = await import('node:child_process');
    const proc = spawn(process.execPath, ['dist/plugins/device-bridge/server.js'], {
      env: {
        ...process.env,
        RIG_ADB_BIN: adb,
        RIG_HDC_BIN: hdc,
        RIG_DEVICE_SCREENSHOT_DIR: shots,
        RIG_WORKSPACE_ROOT: root,
        RIG_WORKSPACE_CODE_ROOT: codeRoot,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const responses = [];
    let buffer = '';
    proc.stdout.on('data', chunk => { buffer += chunk.toString(); });
    const sendRpc = (id, method, params = {}) => proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    sendRpc(1, 'initialize');
    sendRpc(2, 'tools/list');
    sendRpc(3, 'tools/call', { name: 'device_list', arguments: {} });
    sendRpc(4, 'tools/call', { name: 'device_reverse', arguments: { platform: 'android', remotePort: 8080, localPort: 18880 } });
    sendRpc(5, 'tools/call', { name: 'device_reverse', arguments: { platform: 'harmony', remotePort: 8080, localPort: 18880 } });
    sendRpc(6, 'tools/call', { name: 'device_reverse', arguments: { platform: 'android', action: 'list' } });
    sendRpc(7, 'tools/call', { name: 'device_reverse', arguments: { platform: 'android', action: 'remove', remotePort: 8080 } });
    sendRpc(8, 'tools/call', { name: 'device_reverse', arguments: { platform: 'harmony', action: 'remove', remotePort: 8080, localPort: 18880 } });
    sendRpc(9, 'tools/call', { name: 'device_screenshot', arguments: { platform: 'android', filename: 'avd.png' } });
    sendRpc(10, 'tools/call', { name: 'device_ui', arguments: { platform: 'android', action: 'tap', x: 100, y: 200 } });
    sendRpc(11, 'tools/call', { name: 'device_ui', arguments: { platform: 'android', action: 'dump' } });
    sendRpc(12, 'tools/call', { name: 'device_build', arguments: {
      command: process.execPath,
      args: ['-e', 'console.log("built:" + process.cwd())'],
      cwd: '/workspace/app',
    } });
    sendRpc(13, 'tools/call', { name: 'device_build', arguments: { command: process.execPath, cwd: '../outside' } });
    sendRpc(14, 'tools/call', { name: 'device_build', arguments: { command: 'sh' } });
    sendRpc(15, 'tools/call', { name: 'device_build', arguments: { command: '/bin/echo', args: ['nope'] } });
    sendRpc(16, 'tools/call', { name: 'device_build', arguments: {
      command: './build-step.mjs',
      cwd: '/workspace/app',
    } });
    sendRpc(17, 'tools/call', { name: 'device_build', arguments: {
      command: './missing-step.mjs',
      cwd: '/workspace/app',
    } });
    sendRpc(18, 'tools/call', { name: 'device_shell', arguments: {
      platform: 'android',
      command: 'getprop',
      args: ['ro.product.model'],
    } });
    sendRpc(19, 'tools/call', { name: 'device_shell', arguments: {
      platform: 'harmony',
      command: 'param',
      args: ['get', 'const.product.model'],
    } });
    sendRpc(20, 'tools/call', { name: 'device_build', arguments: {
      command: process.execPath,
      args: ['-e', 'console.log("mapped:" + process.cwd())'],
      cwd: '/workspace/code/app',
    } });

    const deadline = Date.now() + 5000;
    while (responses.length < 20 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 50));
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) responses.push(JSON.parse(line));
    }
    proc.kill();
    assert.equal(responses.length, 20);
    const byId = id => responses.find(r => r.id === id);
    assert.equal(byId(2).result.tools.length, 8);
    assert.equal(byId(2).result.tools.at(-1).name, 'device_shell');
    const listData = JSON.parse(byId(3).result.content[0].text);
    assert.match(listData.android, /emulator-5554/);
    assert.match(listData.harmony, /127\.0\.0\.1:5555/);
    assert.equal(JSON.parse(byId(4).result.content[0].text).status, 'reversed');
    assert.equal(JSON.parse(byId(5).result.content[0].text).platform, 'harmony');
    const listed = JSON.parse(byId(6).result.content[0].text);
    assert.equal(listed.status, 'listed');
    assert.equal(listed.platform, 'android');
    assert.match(listed.output, /--list/);
    const removedAndroid = JSON.parse(byId(7).result.content[0].text);
    assert.equal(removedAndroid.status, 'removed');
    assert.equal(removedAndroid.remotePort, 8080);
    assert.equal(JSON.parse(byId(8).result.content[0].text).status, 'removed');
    const shotData = JSON.parse(byId(9).result.content[0].text);
    assert.equal(shotData.bytes, 4);
    assert.equal(await readFile(shotData.path).then(b => b.length), 4);
    assert.equal(JSON.parse(byId(10).result.content[0].text).status, 'ok');
    assert.match(JSON.parse(byId(11).result.content[0].text).layout, /<hierarchy>/);
    const buildData = JSON.parse(byId(12).result.content[0].text);
    assert.equal(buildData.status, 'ok');
    assert.equal(buildData.command, process.execPath);
    assert.equal(buildData.cwd, join(codeRoot, 'app'));
    assert.match(buildData.output, /built:/);
    assert.match(buildData.output, /code\/app$/);
    assert.match(byId(13).error.message, /cwd 必须位于工作区代码目录内/);
    assert.match(byId(14).error.message, /不允许执行系统 shell 或破坏性命令/);
    assert.match(byId(15).error.message, /command 必须位于工作区代码目录内/);
    const relativeBuild = JSON.parse(byId(16).result.content[0].text);
    assert.equal(relativeBuild.status, 'ok');
    assert.equal(relativeBuild.cwd, join(codeRoot, 'app'));
    assert.match(relativeBuild.output, /relative-built:/);
    assert.match(relativeBuild.output, /code\/app$/);
    assert.match(byId(17).error.message, /未找到命令/);
    assert.doesNotMatch(byId(17).error.message, /RIG_ADB_BIN/);
    const androidShell = JSON.parse(byId(18).result.content[0].text);
    assert.equal(androidShell.status, 'ok');
    assert.equal(androidShell.platform, 'android');
    assert.match(androidShell.output, /android-shell:getprop ro\.product\.model/);
    const harmonyShell = JSON.parse(byId(19).result.content[0].text);
    assert.equal(harmonyShell.status, 'ok');
    assert.equal(harmonyShell.platform, 'harmony');
    assert.match(harmonyShell.output, /harmony-shell:param get const\.product\.model/);
    const strippedBuild = JSON.parse(byId(20).result.content[0].text);
    assert.equal(strippedBuild.status, 'ok');
    assert.equal(strippedBuild.cwd, join(codeRoot, 'app'));
    assert.match(strippedBuild.output, /mapped:/);
    assert.match(strippedBuild.output, /code\/app$/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('rig plugin auto-detects matching workspace plugins and respects enable/disable overrides', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-plugin-scope-'));
  const state = join(base, 'state');
  const wsA = join(base, 'wsA');
  const wsB = join(base, 'wsB');
  try {
    await mkdir(state);
    await mkdir(join(wsA, 'code', 'offline', 'android'), { recursive: true });
    await mkdir(join(wsB, 'code', 'web'), { recursive: true });
    await writeFile(join(state, 'config.json'), JSON.stringify({
      main: 'codex',
      current: 'alpha',
      agents: ['codex'],
      workspaces: { alpha: wsA, beta: wsB },
    }));
    const runCli = (...args) => spawnSync(process.execPath, ['dist/cli.js', ...args], {
      env: { ...process.env, RIG_HOME: state },
      encoding: 'utf8',
    });
    const list0 = runCli('plugin', 'list');
    assert.equal(list0.status, 0, list0.stderr);
    assert.match(list0.stdout, /device-bridge\s+\[auto:alpha\]/);
    assert.match(list0.stdout, /browser-preview\s+\[idle\]/);

    const { resolveWorkspacePlugins } = await import('../dist/plugins/index.js');
    const cfg0 = JSON.parse(await readFile(join(state, 'config.json'), 'utf8'));
    const autoA = await resolveWorkspacePlugins({ name: 'alpha', root: wsA }, cfg0, undefined);
    const autoB = await resolveWorkspacePlugins({ name: 'beta', root: wsB }, cfg0, undefined);
    assert.ok(autoA['device-bridge']);
    assert.equal(autoA['device-bridge'].env?.RIG_WORKSPACE_ROOT, wsA);
    assert.match(autoA['device-bridge'].env?.RIG_SCREENSHOT_DIR ?? '', /agent-home\/screenshots$/);
    assert.equal(autoA['device-bridge'].env?.RIG_APP_PREVIEW_URLS, 'http://127.0.0.1:8080');
    assert.equal(autoB['device-bridge'], undefined);

    const autoBWithApp = await resolveWorkspacePlugins(
      { name: 'beta', root: wsB },
      cfg0,
      { version: 1, dockerfile: 'Dockerfile', app: { cwd: 'code/web', port: 8080, start: ['true'], stop: ['true'], health: ['true'] } },
    );
    assert.ok(autoBWithApp['browser-preview']);
    assert.equal(autoBWithApp['browser-preview'].env?.RIG_APP_PREVIEW_URLS, 'http://127.0.0.1:8080');
    assert.match(autoBWithApp['browser-preview'].env?.RIG_SCREENSHOT_DIR ?? '', /agent-home\/screenshots$/);

    const autoMultiApp = await resolveWorkspacePlugins(
      { name: 'beta', root: wsB },
      cfg0,
      {
        version: 1,
        dockerfile: 'Dockerfile',
        app: {
          cwd: 'code/web',
          start: ['true'],
          stop: ['true'],
          health: ['true'],
          ports: [{ host: 18880, container: 8080 }, { host: 15000, container: 5000 }],
        },
      },
    );
    assert.equal(
      autoMultiApp['browser-preview'].env?.RIG_APP_PREVIEW_URLS,
      'http://127.0.0.1:18880,http://127.0.0.1:15000',
    );

    const dis = runCli('plugin', 'disable', 'device-bridge', 'alpha');
    assert.equal(dis.status, 0, dis.stderr);
    const cfg1 = JSON.parse(await readFile(join(state, 'config.json'), 'utf8'));
    assert.deepEqual(cfg1.workspaceDisabledPlugins?.alpha, ['device-bridge']);
    const afterDis = await resolveWorkspacePlugins({ name: 'alpha', root: wsA }, cfg1, undefined);
    assert.equal(afterDis['device-bridge'], undefined);

    const en = runCli('plugin', 'enable', 'device-bridge', 'alpha');
    assert.equal(en.status, 0, en.stderr);
    const cfg2 = JSON.parse(await readFile(join(state, 'config.json'), 'utf8'));
    assert.ok(cfg2.workspaceMcpServers?.alpha?.['device-bridge']);
    assert.equal(cfg2.workspaceDisabledPlugins?.alpha, undefined);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('rig-browser-mcp exposes browser_inspect and browser_screenshot over stdio JSON-RPC', async () => {
  const { spawn } = await import('node:child_process');
  const proc = spawn(process.execPath, ['dist/plugins/browser-preview/server.js'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const responses = [];
  let buffer = '';
  proc.stdout.on('data', chunk => { buffer += chunk.toString(); });
  const sendRpc = (id, method, params = {}) => proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  sendRpc(1, 'initialize');
  sendRpc(2, 'tools/list');
  const deadline = Date.now() + 5000;
  while (responses.length < 2 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 50));
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) responses.push(JSON.parse(line));
  }
  proc.kill();
  assert.equal(responses.length, 2);
  const tools = responses.find(r => r.id === 2).result.tools.map(t => t.name);
  assert.deepEqual(tools, ['browser_inspect', 'browser_screenshot']);
});

test('CodexAppServerSession reuses a single persistent process across multiple turns', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-app-server-'));
  const bin = join(base, 'bin');
  const origPath = process.env.PATH;
  try {
    await mkdir(bin);
    const bootLog = join(base, 'boots.log');
    await writeFile(join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv[2] !== 'app-server') process.exit(2);
fs.appendFileSync(${JSON.stringify(bootLog)}, 'boot\\n');
const rl = readline.createInterface({ input: process.stdin });
let turnSeq = 0;
rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    console.log(JSON.stringify({ id: req.id, result: { userAgent: 'mock' } }));
  } else if (req.method === 'thread/start') {
    console.log(JSON.stringify({ id: req.id, result: { thread: { id: 'thr-1' } } }));
  } else if (req.method === 'turn/start') {
    turnSeq++;
    const txt = req.params.input[0].text;
    console.log(JSON.stringify({ id: req.id, result: { turn: { id: 'turn-' + turnSeq, status: 'inProgress' } } }));
    const reply = 'reply-' + turnSeq + ':' + txt;
    console.log(JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: reply.slice(0, 6), itemId: 'item-' + turnSeq, threadId: 'thr-1', turnId: 'turn-' + turnSeq } }));
    console.log(JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: reply.slice(6), itemId: 'item-' + turnSeq, threadId: 'thr-1', turnId: 'turn-' + turnSeq } }));
    console.log(JSON.stringify({ method: 'item/completed', params: { threadId: 'thr-1', turnId: 'turn-' + turnSeq, item: { type: 'agentMessage', text: reply } } }));
    console.log(JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'turn-' + turnSeq, status: 'completed' } } }));
  }
});
`, { mode: 0o700 });
    const { CodexAppServerSession } = await import('../dist/agents/codex-app-server.js');
    const session = new CodexAppServerSession({
      cwd: base,
      options: [],
      env: { ...process.env, PATH: `${bin}:${origPath}` },
    });
    try {
      const tid = await session.ensureReady();
      assert.equal(tid, 'thr-1');
      const deltas = [];
      const r1 = await session.runTurn({ prompt: 'hi', signal: AbortSignal.timeout(5000), onTextDelta: delta => deltas.push(delta) });
      const r2 = await session.runTurn({ prompt: 'status', signal: AbortSignal.timeout(5000) });
      assert.equal(r1.reply, 'reply-1:hi');
      assert.equal(r2.reply, 'reply-2:status');
      assert.deepEqual(deltas, ['reply-', '1:hi']);
      const boots = (await readFile(bootLog, 'utf8')).trim().split('\n');
      assert.equal(boots.length, 1);
    } finally {
      session.close();
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
