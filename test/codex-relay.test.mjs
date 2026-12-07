import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

test('one host authorization reuses the configured model without giving Docker the upstream key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-host-codex-'));
  const before = { ...process.env };
  const calls = [];
  const upstream = createServer((req, res) => {
    calls.push([req.url, req.headers.authorization]);
    req.resume();
    req.on('end', () => res.writeHead(200, {'content-type':'text/event-stream'}).end('data: fixture\n\n'));
  });
  let execution;
  try {
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    process.env.RIG_HOME = join(dir, 'rig');
    process.env.CODEX_HOME = join(dir, 'codex-home');
    process.env.PATH = `${dir}${delimiter}${before.PATH}`;
    await mkdir(process.env.RIG_HOME);
    await mkdir(process.env.CODEX_HOME);
    const ws = { name: 'demo', root: dir };
    const configPath = join(process.env.RIG_HOME, 'config.json');
    await writeFile(configPath, JSON.stringify({ agents:['codex'], current:'demo', workspaces:{demo:dir,other:dir} }));
    await writeFile(join(process.env.CODEX_HOME, 'config.toml'), `model = "fixture-model"
model_provider = "fixture"
[model_providers.fixture]
base_url = "http://127.0.0.1:${upstream.address().port}/v1"
wire_api = "responses"
experimental_bearer_token = "fixture-upstream-key"
`);
    await writeFile(join(dir, 'docker'), '#!/bin/sh\nprintf "localhost\\nlocalhost"\n', {mode:0o700});
    const { agentLaunch } = await import('../dist/sandbox/index.js');
    assert.equal((await agentLaunch(ws, 'codex')).profileId, undefined);
    const enabled = spawnSync(process.execPath, ['dist/cli.js','codex','reuse-host','on'], {encoding:'utf8'});
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.doesNotMatch(await readFile(configPath,'utf8'), /fixture-upstream-key|fixture-model/);
    assert.equal((await agentLaunch(ws, 'codex')).profileId, (await agentLaunch({...ws,name:'other'},'codex')).profileId);
    execution = await agentLaunch(ws, 'codex', [], true);
    assert.match(execution.env.no_proxy, /host\.docker\.internal/);
    assert.doesNotMatch(JSON.stringify([execution.launcher, execution.options, execution.env.RIG_INTERNAL_CODEX_RELAY_TOKEN]), /fixture-upstream-key/);
    const base = JSON.parse(execution.options.find(value => value.startsWith('model_providers.rig_gateway.base_url=')).split('=').slice(1).join('=')).replace('host.docker.internal','127.0.0.1');
    const auth = `Bearer ${execution.env.RIG_INTERNAL_CODEX_RELAY_TOKEN}`;
    const post = (path, model, authorization = auth) => fetch(base + path, {method:'POST',headers:{authorization,'content-type':'application/json'},body:JSON.stringify({model})});
    assert.equal((await post('/responses','fixture-model','Bearer invalid')).status, 401);
    assert.equal((await post('/models','fixture-model')).status, 404);
    assert.equal((await post('/responses','different')).status, 400);
    assert.deepEqual(calls, []);
    const result = await post('/responses','fixture-model');
    assert.equal(await result.text(), 'data: fixture\n\n');
    assert.deepEqual(calls, [['/v1/responses','Bearer fixture-upstream-key']]);
    await execution.close();
    execution = undefined;
    await assert.rejects(post('/responses','fixture-model'));
    assert.equal(spawnSync(process.execPath, ['dist/cli.js','codex','reuse-host','off']).status, 0);
    assert.equal((await agentLaunch(ws, 'codex')).profileId, undefined);
  } finally {
    await execution?.close();
    await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); });
    process.env = before;
    await rm(dir, {recursive:true,force:true});
  }
});

test('rig init defaults compatible host reuse on without overriding explicit off', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-init-host-'));
  try {
    const home = join(dir, 'rig');
    const codexHome = join(dir, 'host');
    const workspace = join(dir, 'work');
    await mkdir(codexHome);
    await mkdir(workspace);
    await writeFile(join(dir, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
(async () => {
  const args = process.argv.slice(2);
  if (args.includes('--version')) { console.log('codex fixture'); return; }
  for await (const _ of process.stdin) {}
  const entry = args.find(arg => arg.startsWith('mcp_servers.rig.args='));
  const {url,token} = JSON.parse(fs.readFileSync(JSON.parse(entry.split('=').slice(1).join('=')).at(-1)));
  const r = await fetch(url, {method:'POST', headers:{authorization:'Bearer '+token}, body:JSON.stringify({id:1,method:'tools/call',params:{name:'probe',arguments:{}}})});
  if ((await r.json()).error) throw Error('probe failed');
  console.log(JSON.stringify({type:'thread.started',thread_id:'fixture'}));
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
    const env = { ...process.env, RIG_HOME: home, CODEX_HOME: codexHome, PATH: `${dir}${delimiter}${process.env.PATH}` };
    const rig = (...args) => spawnSync(process.execPath, [new URL('../dist/cli.js', import.meta.url).pathname, ...args], { cwd:workspace, env, encoding:'utf8', timeout:8000 });
    const settings = async () => JSON.parse(await readFile(join(home,'config.json'),'utf8'));
    const init = () => rig('init','--agents','codex','--skip-channel');
    let run = init();
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal((await settings()).reuseHostCodex, undefined);
    await writeFile(join(codexHome,'config.toml'), 'model = "fixture"\nmodel_provider = "test"\n[model_providers.test]\nbase_url = "http://127.0.0.1:1234/v1"\nexperimental_bearer_token = "fixture-token"\n');
    run = init();
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /已默认启用宿主 Codex/);
    assert.equal((await settings()).reuseHostCodex, true);
    assert.doesNotMatch(await readFile(join(home,'config.json'),'utf8'), /fixture-token/);
    assert.equal(rig('codex','reuse-host','off').status, 0);
    run = init();
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal((await settings()).reuseHostCodex, false);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('relay preserves backoff and trace headers, bounds and redacts diagnostics without retrying', async () => {
  const { startCodexRelay } = await import('../dist/agents/codex-relay.js');
  let calls = 0;
  let large = false;
  const upstream = createServer((req, res) => {
    calls++;
    req.resume();
    req.on('end', () => res.writeHead(503, {
      'content-type': 'application/json', 'retry-after': '42', 'x-cpa-trace-id': 'trace-fixture',
      'set-cookie': 'private=value',
    }).end(JSON.stringify({error:{message: large ? 'x'.repeat(10000) : 'auth_unavailable: no auth available; Bearer upstream-fixture-key api_key=private-value sk-private-key'}})));
  });
  let relay;
  try {
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    relay = await startCodexRelay({model:'fixture',url:new URL(`http://127.0.0.1:${upstream.address().port}/v1/responses`),key:'upstream-fixture-key',id:'fixture'});
    const post = () => fetch(relay.url.replace('host.docker.internal','127.0.0.1')+'/responses', {
      method:'POST',headers:{authorization:`Bearer ${relay.token}`,'content-type':'application/json'},body:JSON.stringify({model:'fixture'}),
    });
    const response = await post();
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '42');
    assert.equal(response.headers.get('x-cpa-trace-id'), 'trace-fixture');
    assert.equal(response.headers.get('set-cookie'), null);
    const body = await response.text();
    assert.match(body, /auth_unavailable/);
    assert.doesNotMatch(body, /upstream-fixture-key|private-value|sk-private-key/);
    assert.equal(calls, 1);
    large = true;
    const bounded = await (await post()).text();
    assert.ok(bounded.length < 1200);
    assert.match(bounded, /diagnostic too large/);
    assert.equal(calls, 2);
  } finally {
    await relay?.close();
    await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); });
  }
});
