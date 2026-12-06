import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as plugins from '../dist/plugins/index.js';
import * as relayModule from '../dist/agents/mcp-relay.js';
import { PLUGIN_API_VERSION } from '../dist/sdk/plugin.js';
import { stateDir } from '../dist/sandbox/spec.js';

const ws = { name: 'contracts', root: join(tmpdir(), 'rig-plugin-contract-workspace') };
const context = { ws, previewUrl: 'http://127.0.0.1:8080', previewUrls: 'http://127.0.0.1:8080,http://127.0.0.1:9090' };

test('plugin registry exposes builtins, tracks sources, rejects collisions and protects builtins', () => {
  assert.equal(typeof plugins.listPlugins, 'function');
  const builtins = Object.values(plugins.BUILTIN_PLUGINS);
  assert.deepEqual(plugins.listPlugins(), builtins);
  for (const builtin of builtins) {
    assert.equal(plugins.getPlugin(builtin.id), builtin);
    assert.equal(plugins.getRegisteredPluginSource(builtin.id), 'builtin');
    assert.equal(builtin.apiVersion, PLUGIN_API_VERSION);
    assert.equal(builtin.scope, 'host');
    assert.equal(typeof builtin.doctor, 'function');
    assert.throws(() => plugins.unregisterPlugin(builtin.id), /内置/);
    assert.throws(() => plugins.registerPlugin({ ...builtin }, '/tmp/collision'), /已注册/);
  }
  const snapshot = plugins.listPlugins();
  snapshot.length = 0;
  assert.equal(plugins.listPlugins().length, builtins.length);
  assert.equal(plugins.getPlugin('toString'), undefined);
  assert.equal(plugins.getRegisteredPluginSource('unknown'), undefined);

  const custom = { apiVersion: PLUGIN_API_VERSION, id: 'contract-registry', description: 'external plugin', mcpServer: { command: 'node' } };
  const legacy = { id: 'contract-legacy', description: 'API version is optional', mcpServer: { url: 'http://localhost/mcp' } };
  try {
    plugins.registerPlugin(custom, '/tmp/plugins/contract-registry');
    plugins.registerPlugin(legacy, '/tmp/plugins/contract-legacy');
    assert.equal(plugins.getPlugin(custom.id), custom);
    assert.equal(plugins.getRegisteredPluginSource(custom.id), '/tmp/plugins/contract-registry');
    assert.ok(plugins.listPlugins().includes(custom));
    assert.throws(() => plugins.registerPlugin(custom, '/tmp/duplicate'), /已注册/);
    assert.throws(() => plugins.registerPlugin({ ...custom, id: 'contract-future', apiVersion: PLUGIN_API_VERSION + 1 }, '/tmp/future'), /API.*版本|版本.*兼容/);
    assert.throws(() => plugins.registerPlugin({ ...custom, id: '../invalid' }, '/tmp/invalid'), /ID|名称|标识/);
    assert.equal(plugins.getPlugin('contract-future'), undefined);
    assert.equal(plugins.getPlugin('../invalid'), undefined);
  } finally {
    plugins.unregisterPlugin(custom.id);
    plugins.unregisterPlugin(legacy.id);
  }
  plugins.unregisterPlugin('unknown');
  assert.equal(plugins.getPlugin(custom.id), undefined);
  assert.equal(plugins.getRegisteredPluginSource(custom.id), undefined);
});

test('buildStdioEnv inherits only basic environment and opt-in host names, then applies explicit env', () => {
  assert.equal(typeof relayModule.buildStdioEnv, 'function');
  const host = Object.freeze({
    PATH: '/safe/bin', HOME: '/home/contract', LANG: 'C.UTF-8', TMPDIR: '/tmp', SystemRoot: 'C:\\Windows',
    ANTHROPIC_API_KEY: 'private-api-key', RIG_WECOM_SECRET: 'private-channel-key',
    RIG_INTERNAL_MCP_TOKEN: 'private-relay-token', NODE_OPTIONS: '--require=private.js',
    LD_PRELOAD: '/private.so', HTTPS_PROXY: 'http://user:secret@proxy',
    CONTRACT_ALLOWED: 'host-allowed', CONTRACT_OVERRIDE: 'host-value',
  });
  const baseline = relayModule.buildStdioEnv({ command: 'node' }, host);
  assert.deepEqual(baseline, { PATH: host.PATH, HOME: host.HOME, LANG: host.LANG, TMPDIR: host.TMPDIR, SystemRoot: host.SystemRoot });
  const server = Object.freeze({
    command: 'node',
    allowedHostEnv: Object.freeze(['CONTRACT_ALLOWED', 'CONTRACT_OVERRIDE', 'NOT_PRESENT']),
    env: Object.freeze({ CONTRACT_OVERRIDE: 'explicit-value', ONLY_EXPLICIT: 'explicit-only', PATH: '/explicit/bin' }),
  });
  const env = relayModule.buildStdioEnv(server, host);
  assert.equal(env.CONTRACT_ALLOWED, 'host-allowed');
  assert.equal(env.CONTRACT_OVERRIDE, 'explicit-value');
  assert.equal(env.ONLY_EXPLICIT, 'explicit-only');
  assert.equal(env.PATH, '/explicit/bin');
  for (const key of ['ANTHROPIC_API_KEY', 'RIG_WECOM_SECRET', 'RIG_INTERNAL_MCP_TOKEN', 'NODE_OPTIONS', 'LD_PRELOAD', 'HTTPS_PROXY', 'NOT_PRESENT']) {
    assert.equal(Object.hasOwn(env, key), false, key);
  }
  assert.equal(host.CONTRACT_OVERRIDE, 'host-value');
  assert.equal(server.allowedHostEnv.length, 3);
});

test('resolvePluginServer supports sync/async resolvers, workspace injection and immutable host allowlists', async () => {
  const staticServer = Object.freeze({ command: 'static', env: Object.freeze({ KEEP: 'kept', WORKSPACE: 'old' }), allowedHostEnv: Object.freeze(['ALREADY', 'REQUIRED']) });
  const plugin = {
    id: 'contract-resolve', description: 'resolve contract', mcpServer: staticServer,
    requiredHostEnv: Object.freeze(['REQUIRED', 'EXTRA']),
    workspaceEnv: { NAME: 'workspaceName', WORKSPACE: 'workspaceRoot', CODE: 'codeRoot', PREVIEW: 'previewUrl', PREVIEWS: 'previewUrls', SHOTS: 'screenshotsDir' },
  };
  const resolved = await plugins.resolvePluginServer(plugin, context);
  assert.notEqual(resolved, staticServer);
  assert.deepEqual(resolved.allowedHostEnv, ['ALREADY', 'REQUIRED', 'EXTRA']);
  assert.deepEqual(resolved.env, {
    KEEP: 'kept', NAME: ws.name, WORKSPACE: ws.root, CODE: join(ws.root, 'code'),
    PREVIEW: context.previewUrl, PREVIEWS: context.previewUrls,
    SHOTS: join(stateDir(ws), 'agent-home', 'screenshots'),
  });
  assert.equal(staticServer.env.WORKSPACE, 'old');
  assert.deepEqual(staticServer.allowedHostEnv, ['ALREADY', 'REQUIRED']);
  assert.equal((await plugins.resolvePluginServer(plugin, { ws, previewUrl: context.previewUrl })).env.PREVIEWS, context.previewUrl);

  const asyncServer = Object.freeze({ command: 'async', env: Object.freeze({ FROM_RESOLVER: 'yes' }) });
  const asyncResult = await plugins.resolvePluginServer({ ...plugin, async resolve(ctx) { assert.equal(ctx, context); return asyncServer; } }, context);
  assert.equal(asyncResult.command, 'async');
  assert.equal(asyncResult.env.FROM_RESOLVER, 'yes');
  assert.equal(asyncResult.env.WORKSPACE, ws.root);
  assert.deepEqual(asyncResult.allowedHostEnv, ['REQUIRED', 'EXTRA']);
  assert.equal(asyncServer.allowedHostEnv, undefined);
  const http = Object.freeze({ url: 'http://localhost/mcp', headers: Object.freeze({ Authorization: 'Bearer explicit' }) });
  assert.deepEqual(await plugins.resolvePluginServer({ ...plugin, resolve: () => http }, context), http);
  await assert.rejects(plugins.resolvePluginServer({ id: 'contract-empty', description: 'missing server' }, context), /contract-empty/);
  await assert.rejects(plugins.resolvePluginServer({ ...plugin, async resolve() { throw new Error('resolver failure'); } }, context), /resolver failure/);
});

test('workspace resolution discovers registered plugins, awaits hooks and enriches legacy explicit configs without changing them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-plugins-contract-'));
  const workspace = { name: 'contract-ws', root: dir };
  const spec = { version: 1, dockerfile: 'Dockerfile', app: { cwd: 'code/web', start: ['true'], stop: ['true'], health: ['true'], ports: [{ host: 18880, container: 8080 }, { host: 15000, container: 5000 }] } };
  const plugin = {
    id: 'contract-auto', description: 'detected external', requiredHostEnv: ['CONTRACT_EXTERNAL_TOKEN'],
    async detect(actualWs, actualSpec) { assert.equal(actualWs, workspace); assert.equal(actualSpec, spec); return true; },
    async resolve(ctx) {
      assert.equal(ctx.spec, spec);
      assert.equal(ctx.settings, settings);
      assert.equal(ctx.previewUrl, 'http://127.0.0.1:18080');
      assert.equal(ctx.previewUrls, 'http://127.0.0.1:18880,http://127.0.0.1:15000');
      return { command: 'external', env: { AUTO: 'yes' } };
    },
  };
  let explicitHookCalls = 0;
  const explicitPlugin = { id: 'contract-explicit', description: 'manual config', requiredHostEnv: ['NEEDED'], async detect() { explicitHookCalls++; return true; }, async resolve() { explicitHookCalls++; throw new Error('must not resolve explicit override'); } };
  const manualOnly = { id: 'contract-manual', description: 'no auto detection', mcpServer: { command: 'manual' } };
  const globalServer = Object.freeze({ command: 'global', allowedHostEnv: Object.freeze(['GLOBAL']) });
  const workspaceServer = Object.freeze({ command: 'workspace', env: Object.freeze({ KEEP: 'yes' }) });
  const settings = {
    agents: [], workspaces: { [workspace.name]: dir }, workspacePreviewPort: { [workspace.name]: 18080 },
    mcpServers: { [explicitPlugin.id]: globalServer, unrelated: { command: 'unrelated' } },
    workspaceMcpServers: { [workspace.name]: { [explicitPlugin.id]: workspaceServer, 'device-bridge': { command: 'legacy-device' } } },
  };
  const before = structuredClone(settings);
  try {
    await mkdir(join(dir, 'code', 'web'), { recursive: true });
    for (const entry of [plugin, explicitPlugin, manualOnly]) plugins.registerPlugin(entry, dir);
    const result = await plugins.resolveWorkspacePlugins(workspace, settings, spec);
    assert.equal(result[plugin.id].command, 'external');
    assert.deepEqual(result[plugin.id].allowedHostEnv, ['CONTRACT_EXTERNAL_TOKEN']);
    assert.deepEqual(result[explicitPlugin.id], { ...workspaceServer, allowedHostEnv: ['NEEDED'] });
    assert.equal(result[manualOnly.id], undefined);
    assert.equal(result.unrelated, settings.mcpServers.unrelated);
    assert.equal(explicitHookCalls, 0);
    assert.equal(result['device-bridge'].command, 'legacy-device');
    assert.ok(result['device-bridge'].allowedHostEnv.includes('RIG_ADB_BIN'));
    assert.ok(result['device-bridge'].allowedHostEnv.includes('RIG_HDC_BIN'));
    assert.ok(result['device-bridge'].allowedHostEnv.includes('ANDROID_WINDOWS_CONFIG'));
    assert.equal(result['browser-preview'].env.RIG_APP_PREVIEW_URLS, 'http://127.0.0.1:18880,http://127.0.0.1:15000');
    assert.ok(result['browser-preview'].allowedHostEnv.includes('RIG_BROWSER_BIN'));
    const globalOnly = await plugins.resolveWorkspacePlugins(workspace, { ...settings, workspaceMcpServers: {}, workspaceDisabledPlugins: { [workspace.name]: [plugin.id, 'browser-preview'] } }, spec);
    assert.deepEqual(globalOnly[explicitPlugin.id].allowedHostEnv, ['GLOBAL', 'NEEDED']);
    assert.equal(globalOnly[plugin.id], undefined);
    assert.equal(globalOnly['browser-preview'], undefined);
    const http = { url: 'http://localhost/explicit' };
    const disabled = await plugins.resolveWorkspacePlugins(workspace, {
      ...settings, mcpServers: { [explicitPlugin.id]: http }, workspaceMcpServers: {},
      workspaceDisabledPlugins: { [workspace.name]: [plugin.id, 'device-bridge', 'browser-preview'] },
    }, spec);
    assert.deepEqual(disabled[explicitPlugin.id], http);
    assert.deepEqual(settings, before);
  } finally {
    for (const entry of [plugin, explicitPlugin, manualOnly]) plugins.unregisterPlugin(entry.id);
    await rm(dir, { recursive: true, force: true });
  }
});

test('builtin doctor checks resolver-selected tools without needing real SDKs or a browser', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-plugin-doctor-'));
  const before = { ...process.env };
  try {
    const good = join(dir, 'good-tool');
    const bad = join(dir, 'bad-tool');
    await writeFile(good, '#!/bin/sh\nprintf "contract tool %s\\n" "$*"\n', { mode: 0o755 });
    await writeFile(bad, '#!/bin/sh\nprintf "contract unavailable\\n" >&2\nexit 1\n', { mode: 0o755 });
    process.env.RIG_ADB_BIN = good;
    process.env.RIG_HDC_BIN = bad;
    process.env.RIG_BROWSER_BIN = good;
    let check = await plugins.getPlugin('device-bridge').doctor();
    assert.equal(check.ok, true, check.message);
    assert.match(check.message, /adb/i);
    assert.match(check.message, /hdc/i);
    check = await plugins.getPlugin('browser-preview').doctor();
    assert.equal(check.ok, true, check.message);
    process.env.RIG_ADB_BIN = bad;
    check = await plugins.getPlugin('device-bridge').doctor();
    assert.equal(check.ok, false, check.message);
    assert.match(check.message, /contract unavailable/);
    process.env.RIG_BROWSER_BIN = join(dir, 'missing-browser');
    check = await plugins.getPlugin('browser-preview').doctor();
    assert.equal(check.ok, false, check.message);
    assert.match(check.message, /missing-browser/);
  } finally {
    process.env = before;
    await rm(dir, { recursive: true, force: true });
  }
});

test('stdio relay actually isolates the child environment and permits declared host variables and explicit overrides', async () => {
  const before = { ...process.env };
  let relay;
  try {
    process.env.RIG_CONTRACT_SECRET = 'must-not-leak';
    process.env.RIG_CONTRACT_ALLOWED = 'allowed-host-value';
    process.env.RIG_CONTRACT_OVERRIDE = 'host-value';
    relay = await relayModule.startMcpRelay({
      contract: {
        command: process.execPath,
        args: ['--input-type=module', '-e', `
          import { createInterface } from 'node:readline';
          createInterface({ input: process.stdin }).on('line', line => {
            const msg = JSON.parse(line);
            console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {
              secret: process.env.RIG_CONTRACT_SECRET ?? null,
              allowed: process.env.RIG_CONTRACT_ALLOWED,
              override: process.env.RIG_CONTRACT_OVERRIDE,
              explicit: process.env.RIG_CONTRACT_EXPLICIT,
              path: process.env.PATH,
            }}));
          });
        `],
        allowedHostEnv: ['RIG_CONTRACT_ALLOWED', 'RIG_CONTRACT_OVERRIDE'],
        env: { RIG_CONTRACT_OVERRIDE: 'explicit-wins', RIG_CONTRACT_EXPLICIT: 'explicit-value' },
      },
    });
    const response = await fetch(`${relay.localBaseUrl}/contract`, {
      method: 'POST', headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'contract-request', method: 'tools/list' }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      jsonrpc: '2.0', id: 'contract-request',
      result: { secret: null, allowed: 'allowed-host-value', override: 'explicit-wins', explicit: 'explicit-value', path: before.PATH },
    });
  } finally {
    if (relay) await relay.close();
    process.env = before;
  }
});
