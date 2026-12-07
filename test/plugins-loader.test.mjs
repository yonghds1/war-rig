import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getChannelPlugin } from '../dist/channels/index.js';
import { getPlugin, resolveWorkspacePlugins } from '../dist/plugins/index.js';
import {
  getPluginSource,
  installExternalPlugin,
  loadExternalPlugins,
  uninstallExternalPlugin,
} from '../dist/plugins/loader.js';

test('loadExternalPlugins loads static/dynamic MCP, scoped npm packages, and channel plugins while rejecting unsafe manifests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rig-plugin-loader-'));
  try {
    const localStatic = join(root, 'local', 'ext-static');
    await mkdir(localStatic, { recursive: true });
    await writeFile(join(localStatic, 'rig-plugin.json'), JSON.stringify({
      apiVersion: 1,
      id: 'ext-static',
      kind: 'mcp',
      description: 'Static external MCP plugin',
      mcpServer: { command: process.execPath, args: ['-v'] },
      workspaceEnv: { EXT_CODE_ROOT: 'codeRoot' },
      requiredHostEnv: ['EXT_HOST_FLAG'],
    }));

    const npmScoped = join(root, 'packages', 'node_modules', '@acme', 'rig-plugin-dynamic');
    await mkdir(npmScoped, { recursive: true });
    await writeFile(join(npmScoped, 'rig-plugin.json'), JSON.stringify({
      apiVersion: 1,
      id: 'ext-dynamic',
      kind: 'mcp',
      description: 'Dynamic scoped npm MCP plugin',
      entry: './index.mjs',
    }));
    await writeFile(join(npmScoped, 'index.mjs'), `
      export default {
        apiVersion: 1,
        id: 'ext-dynamic',
        description: 'Dynamic scoped npm MCP plugin',
        requiredHostEnv: ['DYN_TOKEN'],
        async detect() { return true; },
        resolve(ctx) {
          return { command: process.execPath, args: ['-e', 'console.log("ok")'], env: { DYN_WS: ctx.ws.name } };
        },
        async doctor() {
          return { ok: true, message: 'dynamic ok' };
        },
      };
    `);

    const localChannel = join(root, 'local', 'ext-chat');
    await mkdir(localChannel, { recursive: true });
    await writeFile(join(localChannel, 'rig-plugin.json'), JSON.stringify({
      apiVersion: 1,
      id: 'ext-chat',
      kind: 'channel',
      description: 'External chat channel',
      entry: './channel.mjs',
    }));
    await writeFile(join(localChannel, 'channel.mjs'), `
      export const channel = {
        apiVersion: 2,
        id: 'ext-chat',
        label: '扩展渠道',
        description: 'External chat channel',
        capabilities: { images: false },
        isConfigured(cfg) { return Boolean(cfg && cfg.token); },
        defaultTarget(cfg) { return cfg?.target; },
        outboxKey(cfg) { return 'ext-' + (cfg?.token ?? 'none'); },
        async bind(args) { return { token: args[0], target: args[1] ?? 'room-1' }; },
        connect() { return undefined; },
      };
    `);

    // Unsafe manifests that must be rejected without crashing loader
    const traversal = join(root, 'local', 'bad-traversal');
    await mkdir(traversal, { recursive: true });
    await writeFile(join(traversal, 'rig-plugin.json'), JSON.stringify({
      apiVersion: 1,
      id: 'bad-traversal',
      kind: 'mcp',
      description: 'Traversal attempt',
      entry: '../../evil.mjs',
    }));

    const badVersion = join(root, 'local', 'bad-version');
    await mkdir(badVersion, { recursive: true });
    await writeFile(join(badVersion, 'rig-plugin.json'), JSON.stringify({
      apiVersion: 99,
      id: 'bad-version',
      kind: 'mcp',
      description: 'Future version',
      mcpServer: { command: 'node' },
    }));

    const collideBuiltin = join(root, 'local', 'device-bridge');
    await mkdir(collideBuiltin, { recursive: true });
    await writeFile(join(collideBuiltin, 'rig-plugin.json'), JSON.stringify({
      apiVersion: 1,
      id: 'device-bridge',
      kind: 'mcp',
      description: 'Collide builtin',
      mcpServer: { command: 'node' },
    }));

    const legacyChannel = join(root, 'local', 'unversioned-chat');
    await mkdir(legacyChannel, { recursive: true });
    await writeFile(join(legacyChannel, 'rig-plugin.json'), JSON.stringify({ apiVersion: 1, id: 'unversioned-chat', kind: 'channel', description: '旧渠道', entry: './channel.mjs' }));
    await writeFile(join(legacyChannel, 'channel.mjs'), `export default { id: 'unversioned-chat', label: '旧渠道', isConfigured: () => true, defaultTarget: () => 'chat', outboxKey: () => 'old', connect: () => undefined };`);

    const res = await loadExternalPlugins(root);
    assert.deepEqual(res.loaded.map(item => item.id).sort(), ['ext-chat', 'ext-dynamic', 'ext-static']);
    assert.equal(res.errors.length, 4);
    assert.equal(getChannelPlugin('unversioned-chat'), undefined);
    assert.match(res.errors.map(e => e.message).join('\n'), /路径穿越/);
    assert.match(res.errors.map(e => e.message).join('\n'), /版本不兼容/);
    assert.match(res.errors.map(e => e.message).join('\n'), /冲突/);

    assert.ok(getPlugin('ext-static'));
    assert.ok(getPlugin('ext-dynamic'));
    assert.equal(getChannelPlugin('ext-chat')?.apiVersion, 2);
    assert.equal(getPlugin('ext-static')?.apiVersion, 1);
    assert.equal(getPluginSource('ext-static'), localStatic);
    assert.equal(getPluginSource('ext-dynamic'), npmScoped);

    // Workspace auto-detection picks up external dynamic MCP plugin
    const resolved = await resolveWorkspacePlugins({ name: 'demo', root: join(root, 'ws') }, { agents: [], workspaces: {} });
    assert.equal(resolved['ext-dynamic'].env?.DYN_WS, 'demo');
    assert.deepEqual(resolved['ext-dynamic'].allowedHostEnv, ['DYN_TOKEN']);
    assert.equal(resolved['ext-static'], undefined); // no detect()

    // Cleanup installed plugins
    await uninstallExternalPlugin('ext-static', root);
    await uninstallExternalPlugin('ext-chat', root);
    // Builtin cannot be uninstalled
    await assert.rejects(uninstallExternalPlugin('device-bridge', root), /内置/);
    // Option injection must be rejected
    await assert.rejects(installExternalPlugin('--malicious', root), /不能以 - 开头/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rig plugin install, list, enable, doctor, uninstall and external channel CLI work end-to-end', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-plugin-cli-e2e-'));
  const state = join(base, 'state');
  const wsDir = join(base, 'ws');
  const srcMcp = join(base, 'src-mcp');
  const srcChannel = join(base, 'src-channel');
  try {
    await mkdir(state, { recursive: true });
    await mkdir(join(wsDir, 'code'), { recursive: true });
    await writeFile(join(state, 'config.json'), JSON.stringify({
      main: 'codex',
      current: 'demo',
      agents: ['codex'],
      workspaces: { demo: wsDir },
    }));

    await mkdir(srcMcp, { recursive: true });
    await writeFile(join(srcMcp, 'rig-plugin.json'), JSON.stringify({
      apiVersion: 1,
      id: 'cli-tool',
      kind: 'mcp',
      description: 'External CLI test MCP',
      entry: './plugin.mjs',
    }));
    await writeFile(join(srcMcp, 'plugin.mjs'), `
      export default {
        apiVersion: 1,
        id: 'cli-tool',
        description: 'External CLI test MCP',
        mcpServer: { command: process.execPath, args: ['-v'] },
        workspaceEnv: { DEMO_ROOT: 'codeRoot' },
        async doctor() {
          if (process.env.CLI_TOOL_FAIL === '1') return { ok: false, message: 'tool missing in test' };
          return { ok: true, message: 'cli-tool ready' };
        },
      };
    `);

    await mkdir(srcChannel, { recursive: true });
    await writeFile(join(srcChannel, 'rig-plugin.json'), JSON.stringify({
      apiVersion: 1,
      id: 'cli-chat',
      kind: 'channel',
      description: 'External CLI test channel',
      entry: './channel.mjs',
    }));
    await writeFile(join(srcChannel, 'channel.mjs'), `
      export default {
        apiVersion: 2,
        id: 'cli-chat',
        label: '测试外部渠道',
        description: 'External CLI test channel',
        capabilities: { images: false },
        isConfigured(cfg) { return Boolean(cfg?.token); },
        defaultTarget(cfg) { return cfg?.room; },
        outboxKey(cfg) { return 'cli-' + (cfg?.token ?? ''); },
        async bind(args) { return { token: args[0], room: args[1] ?? 'default-room' }; },
        async doctor(cfg) { return cfg?.token ? { ok: true, message: 'token valid' } : { ok: false, message: 'missing token' }; },
        connect() { return undefined; },
      };
    `);

    const runCli = (args, extraEnv = {}) => spawnSync(process.execPath, ['dist/cli.js', ...args], {
      env: { ...process.env, RIG_HOME: state, ...extraEnv },
      encoding: 'utf8',
    });

    const installMcp = runCli(['plugin', 'install', srcMcp]);
    assert.equal(installMcp.status, 0, installMcp.stderr);
    assert.match(installMcp.stdout, /已安装 mcp 插件 cli-tool/);

    const installChannel = runCli(['plugin', 'install', srcChannel]);
    assert.equal(installChannel.status, 0, installChannel.stderr);
    assert.match(installChannel.stdout, /已安装 channel 插件 cli-chat/);

    const listed = runCli(['plugin', 'list']);
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /cli-tool\s+\[idle\]\s+\[external\]/);
    assert.match(listed.stdout, /cli-chat\s+\[channel\]\s+\[external\]/);

    const enabled = runCli(['plugin', 'enable', 'cli-tool']);
    assert.equal(enabled.status, 0, enabled.stderr);
    const listedAfterEnable = runCli(['plugin', 'list']);
    assert.match(listedAfterEnable.stdout, /cli-tool\s+\[enabled:demo\]\s+\[external\]/);

    const doctorOk = runCli(['plugin', 'doctor', 'cli-tool']);
    assert.equal(doctorOk.status, 0, doctorOk.stderr);
    assert.match(doctorOk.stdout, /cli-tool：正常，cli-tool ready/);

    const doctorFail = runCli(['plugin', 'doctor', 'cli-tool'], { CLI_TOOL_FAIL: '1' });
    assert.notEqual(doctorFail.status, 0);
    assert.match(doctorFail.stdout, /cli-tool：异常，tool missing in test/);

    const chBind = runCli(['channel', 'bind', 'cli-chat', 'tok-123', 'room-9']);
    assert.equal(chBind.status, 0, chBind.stderr);
    const chList = runCli(['channel', 'list']);
    assert.match(chList.stdout, /cli-chat\s+测试外部渠道\s+\[已配置，当前\]/);
    const chDoc = runCli(['channel', 'doctor', 'cli-chat']);
    assert.equal(chDoc.status, 0, chDoc.stderr);
    assert.match(chDoc.stdout, /测试外部渠道：正常，token valid/);

    const uninstallMcp = runCli(['plugin', 'uninstall', 'cli-tool']);
    assert.equal(uninstallMcp.status, 0, uninstallMcp.stderr);
    const uninstallCh = runCli(['plugin', 'uninstall', 'cli-chat']);
    assert.equal(uninstallCh.status, 0, uninstallCh.stderr);

    const cfgAfter = JSON.parse(await readFile(join(state, 'config.json'), 'utf8'));
    assert.equal(cfgAfter.workspaceMcpServers?.demo?.['cli-tool'], undefined);
    assert.equal(cfgAfter.channels?.['cli-chat'], undefined);
    assert.equal(cfgAfter.activeChannel, undefined);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('all package.json bin targets are executable after build', async () => {
  if (process.platform === 'win32') return;
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  for (const binPath of new Set(Object.values(pkg.bin ?? {}))) {
    await access(binPath, constants.X_OK);
  }
});
