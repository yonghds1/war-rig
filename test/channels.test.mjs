import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CHANNEL_API_VERSION, PLUGIN_API_VERSION } from '@yonghds1/war-rig/sdk';

const empty = () => ({ agents: [], workspaces: {} });

function fakeChannel(id, extra = {}) {
  return {
    apiVersion: CHANNEL_API_VERSION,
    id,
    label: `测试渠道 ${id}`,
    isConfigured: config => Boolean(config?.target),
    defaultTarget: config => config?.target,
    outboxKey: () => `outbox-${id}`,
    connect: () => undefined,
    ...extra,
  };
}

test('SDK and channel configuration preserve compatibility and isolate plugin state', async t => {
  const base = await mkdtemp(join(tmpdir(), 'rig-channels-'));
  const before = { ...process.env };
  process.env.RIG_HOME = join(base, 'state');
  delete process.env.RIG_WECOM_SECRET;
  try {
    const { getChannelConfig, setChannelConfig, removeChannelConfig } = await import('../dist/core/config.js');
    const { listChannels, registerChannel, getChannelPlugin, resolveConfiguredChannel, chooseChannel } = await import('../dist/channels/index.js');
    const { wecomChannel } = await import('../dist/channels/wecom/index.js');
    const { handleChannel, handleWeCom } = await import('../dist/cli/config.js');

    await t.test('SDK package export provides versions and generated declarations', async () => {
      assert.equal(CHANNEL_API_VERSION, 2);
      assert.equal(PLUGIN_API_VERSION, 1);
      assert.match(await readFile(new URL('../dist/sdk/channel.d.ts', import.meta.url), 'utf8'), /interface ChannelPlugin/);
      assert.match(await readFile(new URL('../dist/sdk/plugin.d.ts', import.meta.url), 'utf8'), /interface RigMcpPlugin/);
      const { prompt } = await import('../dist/core/prompt.js');
      assert.equal((await import('../dist/channels/wecom/setup.js')).prompt, prompt);
      assert.equal(typeof (await import('../dist/channels/wecom/setup.js')).pairOwner, 'function');
      assert.equal(typeof (await import('../dist/channels/wecom/qr.js')).scanWeCom, 'function');
    });

    await t.test('new configs take precedence and writes/removal migrate legacy config', () => {
      const legacy = { botId: 'legacy', user: 'owner', secret: 'private-secret' };
      const settings = { ...empty(), wecom: legacy };
      assert.equal(getChannelConfig(settings, 'wecom'), legacy);
      assert.equal(getChannelConfig(settings, 'missing'), undefined);
      assert.equal(getChannelConfig(settings, 'toString'), undefined);
      const next = { botId: 'next', user: 'owner-2' };
      settings.channels = { wecom: next };
      assert.equal(getChannelConfig(settings, 'wecom'), next);
      setChannelConfig(settings, 'test', { target: 'test-owner' }, false);
      assert.equal(settings.activeChannel, undefined);
      setChannelConfig(settings, 'wecom', next);
      assert.equal(settings.activeChannel, 'wecom');
      assert.equal(settings.wecom, undefined);
      settings.wecom = legacy;
      removeChannelConfig(settings, 'wecom');
      assert.equal(settings.wecom, undefined);
      assert.equal(settings.channels.wecom, undefined);
      assert.equal(settings.activeChannel, undefined);
      assert.deepEqual(settings.channels.test, { target: 'test-owner' });
    });

    await t.test('registry respects active configured channel with deterministic fallback', () => {
      const first = fakeChannel('first');
      const second = fakeChannel('second');
      registerChannel(first);
      registerChannel(second);
      assert.equal(getChannelPlugin('first'), first);
      assert.throws(() => registerChannel(first), /已注册/);
      assert.throws(() => registerChannel(fakeChannel('future', { apiVersion: 3 })), /版本不兼容/);
      assert.throws(() => registerChannel(fakeChannel('legacy', { apiVersion: 1 })), /版本不兼容/);
      assert.throws(() => registerChannel(fakeChannel('unversioned', { apiVersion: undefined })), /版本不兼容/);
      const snapshot = listChannels();
      snapshot.length = 0;
      assert.ok(listChannels().length >= 3);
      const settings = { ...empty(), channels: { first: { target: 'one' }, second: { target: 'two' } }, activeChannel: 'second' };
      assert.equal(resolveConfiguredChannel(settings), second);
      settings.activeChannel = 'missing';
      assert.equal(resolveConfiguredChannel(settings), first);
      settings.activeChannel = 'second';
      delete settings.channels.second;
      assert.equal(resolveConfiguredChannel(settings), first);
      delete settings.channels.first;
      assert.equal(resolveConfiguredChannel(settings), undefined);
      settings.wecom = { botId: 'legacy', user: 'owner', secret: 'secret' };
      assert.equal(resolveConfiguredChannel(settings), wecomChannel);
    });

    await t.test('WeCom owns credentials, targets, old outbox identity, and message channelId', async () => {
      const config = { botId: 'bot', user: 'owner', chat: 'private-chat', secret: 'private-secret' };
      assert.deepEqual(wecomChannel.capabilities, { images: true, files: false, richText: true });
      assert.equal(wecomChannel.isConfigured(config), true);
      assert.equal(wecomChannel.isConfigured(undefined), false);
      assert.equal(wecomChannel.isConfigured({ botId: 'bot', user: 'owner' }), false);
      process.env.RIG_WECOM_SECRET = 'env-secret';
      assert.equal(wecomChannel.isConfigured({ botId: 'bot', user: 'owner' }), true);
      delete process.env.RIG_WECOM_SECRET;
      assert.equal(wecomChannel.defaultTarget(config), 'private-chat');
      assert.equal(wecomChannel.defaultTarget({ ...config, chat: undefined }), 'owner');
      assert.equal(wecomChannel.outboxKey(config), createHash('sha256').update(JSON.stringify(['bot', 'owner'])).digest('hex'));
      assert.equal(wecomChannel.outboxKey({ ...config, secret: 'rotated' }), wecomChannel.outboxKey(config));
      assert.notEqual(wecomChannel.outboxKey({ ...config, user: 'other' }), wecomChannel.outboxKey(config));
      assert.equal((await wecomChannel.doctor(config)).ok, true);
      assert.equal((await wecomChannel.doctor(undefined)).ok, false);
      await assert.rejects(wecomChannel.bind(['bot']), /用法/);
      assert.deepEqual(await wecomChannel.bind(['bot', 'new-owner'], config), { botId: 'bot', user: 'new-owner', secret: 'private-secret' });
      assert.deepEqual(await wecomChannel.bind(['new-bot', 'owner'], config), { botId: 'new-bot', user: 'owner' });
      const { WeCom } = await import('../dist/channels/wecom/client.js');
      const oldRun = WeCom.prototype.run;
      const oldClose = WeCom.prototype.close;
      const received = [];
      WeCom.prototype.run = function (_botId, _secret, _user, onMessage, onReady, onImageError) {
        this.socket.on('error', () => {});
        const message = { id: 'msg', chat: 'owner', text: 'hello' };
        onMessage(message);
        onImageError(message, new Error('media'));
        return Promise.resolve();
      };
      WeCom.prototype.close = function () { this.socket.terminate(); };
      try {
        const started = wecomChannel.connect(config, { onMessage: message => received.push(message), onImageError: message => received.push(message) });
        await started.done;
        started.connection.close();
        assert.equal(received.length, 2);
        assert.ok(received.every(message => message.channelId === 'wecom'));
      } finally {
        WeCom.prototype.run = oldRun;
        WeCom.prototype.close = oldClose;
      }
    });

    await t.test('generic CLI setup, bind, use, doctor, removal delegate channel-local config', async () => {
      const settings = empty();
      const configured = { target: 'custom-owner' };
      const custom = fakeChannel('custom', {
        async setup(ctx, args, current) {
          assert.equal(typeof ctx.prompt, 'function');
          assert.deepEqual(args, ['--example']);
          assert.equal(current, undefined);
          return configured;
        },
        async bind(args, current) {
          assert.equal(current, configured);
          return { target: args[0] };
        },
        async doctor(current) {
          assert.deepEqual(current, { target: 'bound-owner' });
          return { ok: true, message: '测试诊断通过' };
        },
      });
      registerChannel(custom);
      assert.equal(await handleChannel('setup', ['channel', 'setup', 'custom', '--example'], settings), true);
      assert.equal(settings.activeChannel, 'custom');
      assert.equal(getChannelConfig(settings, 'custom'), configured);
      await handleChannel('bind', ['channel', 'bind', 'custom', 'bound-owner'], settings);
      setChannelConfig(settings, 'first', { target: 'first-owner' });
      await handleChannel('use', ['channel', 'use', 'custom'], settings);
      assert.equal(settings.activeChannel, 'custom');
      await handleChannel('list', ['channel', 'list'], settings);
      await handleChannel('doctor', ['channel', 'doctor', 'custom'], settings);
      const persisted = JSON.parse(await readFile(join(process.env.RIG_HOME, 'config.json'), 'utf8'));
      assert.deepEqual(persisted.channels.custom, { target: 'bound-owner' });
      await handleChannel('remove', ['channel', 'remove', 'custom'], settings);
      assert.equal(settings.activeChannel, undefined);
      assert.equal(getChannelConfig(settings, 'custom'), undefined);
      assert.deepEqual(getChannelConfig(settings, 'first'), { target: 'first-owner' });
      await assert.rejects(handleChannel('use', ['channel', 'use', 'custom'], settings), /尚未配置/);
      await assert.rejects(handleChannel('setup', ['channel', 'setup', 'unknown'], settings), /未知渠道/);
      registerChannel(fakeChannel('cancel', { setup: async () => undefined }));
      const beforeCancel = JSON.stringify(settings);
      await handleChannel('setup', ['channel', 'setup', 'cancel'], settings);
      assert.equal(JSON.stringify(settings), beforeCancel);
      await handleWeCom('bind', ['wecom', 'bind', 'legacy-bot', 'legacy-owner'], settings);
      assert.deepEqual(settings.channels.wecom, { botId: 'legacy-bot', user: 'legacy-owner' });
      assert.equal(settings.activeChannel, 'wecom');
      assert.equal(settings.wecom, undefined);
    });

    await t.test('channel chooser builds its menu from the registry and host saves setup result', async () => {
      const settings = empty();
      const selected = fakeChannel('menu', {
        async setup(ctx, args, current) {
          assert.equal(ctx.prompt, ask);
          assert.deepEqual(args, []);
          assert.equal(current, undefined);
          return { target: 'menu-owner' };
        },
      });
      registerChannel(selected);
      const inputTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
      const outputTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
      const menuIndex = String(listChannels().findIndex(channel => channel.id === 'menu') + 1);
      let calls = 0;
      async function ask(label) {
        assert.match(label, /测试渠道 menu/);
        return ++calls === 1 ? 'invalid' : menuIndex;
      }
      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
      Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
      try {
        await chooseChannel(settings, ask);
        assert.equal(calls, 2);
        assert.equal(settings.activeChannel, 'menu');
        assert.deepEqual(settings.channels.menu, { target: 'menu-owner' });
        assert.deepEqual(JSON.parse(await readFile(join(process.env.RIG_HOME, 'config.json'), 'utf8')).channels.menu, { target: 'menu-owner' });
      } finally {
        if (inputTTY) Object.defineProperty(process.stdin, 'isTTY', inputTTY);
        else delete process.stdin.isTTY;
        if (outputTTY) Object.defineProperty(process.stdout, 'isTTY', outputTTY);
        else delete process.stdout.isTTY;
      }
    });

    await t.test('public CLI keeps legacy wecom bind and supports generic channel commands', async () => {
      const state = join(base, 'cli-state');
      const env = { ...before, RIG_HOME: state, RIG_WECOM_SECRET: 'environment-only-secret' };
      const rig = (...args) => spawnSync(process.execPath, ['dist/cli.js', ...args], { env, encoding: 'utf8', timeout: 10000 });
      let result = rig('wecom', 'bind', 'cli-bot', 'cli-owner');
      assert.equal(result.status, 0, result.stderr);
      let saved = JSON.parse(await readFile(join(state, 'config.json'), 'utf8'));
      assert.equal(saved.activeChannel, 'wecom');
      assert.deepEqual(saved.channels.wecom, { botId: 'cli-bot', user: 'cli-owner' });
      assert.equal(saved.wecom, undefined);
      result = rig('channel', 'list');
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /wecom.*已配置.*当前/);
      result = rig('channel', 'doctor', 'wecom');
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /正常/);
      assert.doesNotMatch(result.stdout + result.stderr, /environment-only-secret/);
      assert.equal(rig('channel', 'use', 'wecom').status, 0);
      assert.equal(rig('channel', 'remove', 'wecom').status, 0);
      saved = JSON.parse(await readFile(join(state, 'config.json'), 'utf8'));
      assert.equal(saved.activeChannel, undefined);
      assert.equal(saved.channels.wecom, undefined);
      result = rig('wecom', 'setup', '--manual');
      assert.equal(result.status, 1);
      assert.match(result.stderr, /交互终端/);
    });
  } finally {
    process.env = before;
    await rm(base, { recursive: true, force: true });
  }
});

test('start uses a custom channel config, target and outbox, and drops unsupported images', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-custom-channel-start-'));
  try {
    const root = join(base, 'workspace');
    const state = join(base, 'state');
    const bin = join(base, 'bin');
    await mkdir(root);
    await mkdir(bin);
    await writeFile(join(bin, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { join } from 'node:path';
      import { readdir } from 'node:fs/promises';
      import { registerChannel } from './dist/channels/index.js';
      import { Runtime } from './dist/runtime/index.js';
      import { handleStart } from './dist/cli/start.js';
      const config = { target: 'startup-target', identity: 'custom-account' };
      const calls = [];
      const received = [];
      let finish;
      const done = new Promise(resolve => { finish = resolve; });
      registerChannel({
        apiVersion: 2,
        id: 'test-text', label: '纯文本渠道', capabilities: { images: false },
        isConfigured: value => value === config,
        defaultTarget(value) { assert.equal(value, config); return value.target; },
        outboxKey(value) { assert.equal(value, config); return value.identity; },
        connect(value, handlers) {
          assert.equal(value, config);
          setImmediate(() => {
            handlers.onReady?.();
            handlers.onMessage({ id: 'msg', chat: 'reply-target', text: 'hello', channelId: 'test-text', reply: { createSession() { return { publish() {}, complete: async () => {}, abort: async () => {} }; } } });
          });
          return { connection: { async notify(chat, text, options) { calls.push({ chat, text, options }); }, close() { finish(); } }, done };
        },
      });
      const receive = Runtime.prototype.receive;
      const idle = Runtime.prototype.idle;
      const originalClose = Runtime.prototype.close;
      Runtime.prototype.receive = async function(message) {
        received.push(message);
        await this.send(message.chat, 'text reply', { images: ['/unused/image.png'], channelId: message.channelId });
        await this.notice(message.chat, 'task notice', message.channelId);
        await this.speak('local-background', 'local reply');
        await this.notice('local-background', 'local task result');
        setTimeout(() => process.emit('SIGTERM'), 100);
      };
      Runtime.prototype.idle = async function() {};
      Runtime.prototype.close = async function() {};
      const settings = { agents: [], main: 'claude', current: 'demo', workspaces: { demo: process.env.TEST_WORKSPACE }, activeChannel: 'test-text', channels: { 'test-text': config } };
      try {
        await handleStart(['start'], settings, 'test');
        assert.equal(received.length, 1);
        assert.equal(received[0].id, 'test-text:msg');
        assert.equal(received[0].channelId, 'test-text');
        assert.equal(typeof received[0].reply.createSession, 'function');
        const reply = calls.find(call => call.text === 'text reply');
        assert.equal(reply.chat, 'reply-target');
        assert.equal(reply.options, undefined);
        assert.ok(calls.every(call => call.chat === 'reply-target'));
        assert.ok(calls.some(call => call.chat === 'reply-target' && call.text === 'task notice'));
        assert.deepEqual(await readdir(join(process.env.RIG_HOME, 'outbox', 'custom-account')), []);
      } finally {
        Runtime.prototype.receive = receive;
        Runtime.prototype.idle = idle;
        Runtime.prototype.close = originalClose;
      }
    `], {
      env: { ...process.env, RIG_HOME: state, PATH: `${bin}:${process.env.PATH}`, TEST_WORKSPACE: root },
      encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.match(result.stdout, /纯文本渠道/);
    assert.doesNotMatch(result.stdout + result.stderr, /企微/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
