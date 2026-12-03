import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startMcpRelay } from '../dist/agents/mcp-relay.js';

test('startMcpRelay relays stdio and HTTP external MCPs with random port and bearer auth', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-mcp-relay-'));
  const stdioScript = join(dir, 'stdio-mcp.mjs');
  await writeFile(stdioScript, `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { echo: msg.method, secret: process.env.HOST_ONLY_SECRET } }));
});
`);

  let seenHeader = '';
  const httpUpstream = createServer((req, res) => {
    seenHeader = String(req.headers['x-upstream-secret'] ?? '');
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const msg = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));
    });
  });
  await new Promise(resolve => httpUpstream.listen(0, '127.0.0.1', resolve));
  const httpAddr = httpUpstream.address();

  const relay = await startMcpRelay({
    localStdio: { command: process.execPath, args: [stdioScript], env: { HOST_ONLY_SECRET: 'host-secret-1' } },
    remoteHttp: { url: `http://127.0.0.1:${httpAddr.port}/mcp`, headers: { 'x-upstream-secret': 'host-secret-2' } },
  });

  try {
    const unauth = await fetch(`${relay.localBaseUrl}/localStdio`, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    const missing = await fetch(`${relay.localBaseUrl}/unknown`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relay.token}` },
      body: '{}',
    });
    assert.equal(missing.status, 404);

    const notify = await fetch(`${relay.localBaseUrl}/localStdio`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notify.status, 202);

    const stdioRes = await fetch(`${relay.localBaseUrl}/localStdio`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'req-1', method: 'tools/list' }),
    });
    assert.equal(stdioRes.status, 200);
    assert.deepEqual(await stdioRes.json(), {
      jsonrpc: '2.0',
      id: 'req-1',
      result: { echo: 'tools/list', secret: 'host-secret-1' },
    });

    const httpRes = await fetch(`${relay.localBaseUrl}/remoteHttp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call' }),
    });
    assert.equal(httpRes.status, 200);
    assert.equal(seenHeader, 'host-secret-2');
    assert.deepEqual(await httpRes.json(), { jsonrpc: '2.0', id: 7, result: { ok: true } });
  } finally {
    await relay.close();
    httpUpstream.closeAllConnections();
    httpUpstream.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('rig mcp CLI manages external mcpServers in config.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-mcp-cli-'));
  const env = { ...process.env, RIG_HOME: dir };
  const rig = (...args) => spawnSync(process.execPath, ['dist/cli.js', ...args], { env, encoding: 'utf8' });
  try {
    assert.equal(rig('mcp', 'add', 'docs', 'https://mcp.example.com/mcp').status, 0);
    assert.equal(rig('mcp', 'add', 'playwright', '--', 'npx', '-y', '@playwright/mcp').status, 0);
    const listed = rig('mcp', 'list');
    assert.equal(listed.status, 0);
    assert.match(listed.stdout, /docs\s+http\s+https:\/\/mcp\.example\.com\/mcp/);
    assert.match(listed.stdout, /playwright\s+stdio\s+npx -y @playwright\/mcp/);

    assert.equal(rig('mcp', 'remove', 'docs').status, 0);
    const cfg = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
    assert.equal(cfg.mcpServers.docs, undefined);
    assert.deepEqual(cfg.mcpServers.playwright, { command: 'npx', args: ['-y', '@playwright/mcp'] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('registerApplication validates and activates container application on host', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-app-reg-'));
  const stateRoot = join(dir, 'state');
  const root = join(dir, 'work');
  const env = { ...process.env, RIG_HOME: stateRoot };
  try {
    await mkdir(join(root, 'code', 'web'), { recursive: true });
    await mkdir(join(root, '.rig'), { recursive: true });
    await writeFile(join(root, '.rig', 'Dockerfile'), 'FROM alpine:3\n');
    await writeFile(join(root, '.rig', 'sandbox.json'), JSON.stringify({ version: 1, dockerfile: '.rig/Dockerfile' }));
    const rig = (...args) => spawnSync(process.execPath, ['dist/cli.js', ...args], { env, encoding: 'utf8' });
    assert.equal(rig('workspace', 'add', 'app-ws', root).status, 0);
    assert.equal(rig('workspace', 'activate', 'app-ws').status, 0);

    const { registerApplication, active } = await import('../dist/sandbox/index.js');
    const script = `
process.env.RIG_HOME = ${JSON.stringify(stateRoot)};
import('./dist/sandbox/index.js').then(async ({ registerApplication, active }) => {
  const ws = { name: 'app-ws', root: ${JSON.stringify(root)} };
  await registerApplication(ws, { cwd: 'code/web', start: ['pnpm', 'dev'], stop: ['pkill', 'node'], health: ['true'], port: 8080 });
  const spec = await active(ws);
  console.log(JSON.stringify(spec.app));
});
`;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const appCfg = JSON.parse(run.stdout.trim());
    assert.equal(appCfg.cwd, 'code/web');
    assert.equal(appCfg.port, 8080);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
