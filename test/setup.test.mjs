import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { incoming } from '../dist/channels/wecom/client.js';
import { confined } from '../dist/sandbox/index.js';

test('CLI version matches the package manifest without loading workspace config', async () => {
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const option of ['--version', '-v']) {
    const result = spawnSync(process.execPath, ['dist/cli.js', option], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), version);
  }
});

test('local preview defaults to 8080 and supports rig config preview override on docker run', async () => {
  const { prepare, previewUrls, resolvedAppPorts, validateApplication } = await import('../dist/sandbox/index.js');
  const app = { cwd: 'code', start: ['npm', 'start'], stop: ['true'], health: ['true'], port: 3000 };
  assert.deepEqual(resolvedAppPorts(app), [{ host: 8080, container: 3000 }]);
  assert.deepEqual(previewUrls(app), ['http://127.0.0.1:8080']);
  assert.deepEqual(resolvedAppPorts(app, 18880), [{ host: 18880, container: 3000 }]);
  assert.deepEqual(previewUrls(app, 18880), ['http://127.0.0.1:18880']);
  assert.deepEqual(resolvedAppPorts({ ...app, port: undefined, ports: [{ container: 5173 }] }, 18880), [{ host: 18880, container: 5173 }]);

  const base = await mkdtemp(join(tmpdir(), 'rig-preview-'));
  const before = { ...process.env };
  try {
    const root = join(base, 'work');
    const bin = join(base, 'bin');
    const stateRoot = join(base, 'state');
    const dockerArgsLog = join(base, 'docker-args.log');
    process.env.RIG_HOME = stateRoot;
    process.env.PATH = `${bin}:${before.PATH}`;
    await mkdir(bin);
    await mkdir(stateRoot, { recursive: true });
    await mkdir(join(root, 'code'), { recursive: true });
    await mkdir(join(root, '.rig'), { recursive: true });
    await writeFile(join(root, '.rig', 'Dockerfile'), 'FROM alpine:3\n');
    await writeFile(join(root, '.rig', 'sandbox.json'), JSON.stringify({
      version: 1,
      dockerfile: '.rig/Dockerfile',
      app,
    }));
    await assert.rejects(validateApplication({ name: 'p', root }, { ...app, port: 70000 }), /1-65535/);
    await assert.rejects(validateApplication({ name: 'p', root }, { ...app, ports: [{ host: 18880, container: 3000 }, { host: 18880, container: 4000 }] }), /宿主机端口不能重复/);

    const env = { ...before, RIG_HOME: stateRoot, PATH: `${bin}:${before.PATH}` };
    await writeFile(join(bin, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(dockerArgsLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'image' && process.argv[3] === 'inspect') {
  console.log(JSON.stringify([{ Id: 'sha256:test', Config: { Labels: {} } }]));
}
`, { mode: 0o700 });

    const rig = (...args) => spawnSync(process.execPath, ['dist/cli.js', ...args], { env, encoding: 'utf8' });
    assert.equal(rig('workspace', 'add', 'preview-ws', root).status, 0);
    assert.equal(rig('workspace', 'activate', 'preview-ws').status, 0);
    assert.equal(rig('workspace', 'app-activate', 'preview-ws').status, 0);
    assert.equal(rig('config', 'preview', '18880').status, 0);
    assert.equal(rig('git', 'identity', 'Alice', 'alice@example.com').status, 0);
    assert.equal(rig('git', 'identity', 'Work', 'work@company.com', 'preview-ws').status, 0);
    assert.equal(rig('git', 'identity', 'clear', 'preview-ws').status, 0);
    assert.equal(rig('git', 'identity', 'clear').status, 0);
    const savedCfg = JSON.parse(await readFile(join(stateRoot, 'config.json'), 'utf8'));
    assert.equal(savedCfg.git, undefined);
    assert.equal(savedCfg.workspaceGit?.['preview-ws'], undefined);
    rig('workspace', 'start', 'preview-ws');
    const calls = (await readFile(dockerArgsLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const runCall = calls.find(args => args[0] === 'run');
    assert.ok(runCall);
    const pIdx = runCall.indexOf('-p');
    assert.ok(pIdx >= 0);
    assert.equal(runCall[pIdx + 1], '127.0.0.1:18880:3000');
  } finally {
    process.env = before;
    await rm(base, { recursive: true, force: true });
  }
});

test('only the bound private text sender can route a message', () => {
  const body = { msgid: 'm', chattype: 'single', msgtype: 'text', from: { userid: 'owner' }, text: { content: 'hello' } };
  const frame = { cmd: 'aibot_msg_callback', body };
  assert.deepEqual(incoming(frame, 'owner'), { id: 'm', chat: 'owner', text: 'hello', verifiedAudience: { sender: 'owner', kind: 'private' } });
  assert.equal(incoming(frame, 'other'), undefined);
  assert.equal(incoming({ ...frame, body: { ...body, chattype: 'group' } }, 'owner'), undefined);
});

test('parses WeCom image and mixed frames and decrypts downloaded media', async () => {
  const { createCipheriv, randomBytes } = await import('node:crypto');
  const { decryptWeComMedia, downloadWeComImages } = await import('../dist/channels/wecom/client.js');

  const imageFrame = {
    cmd: 'aibot_msg_callback',
    body: {
      msgid: 'm-img',
      chattype: 'single',
      msgtype: 'image',
      from: { userid: 'owner' },
      image: { url: 'https://wecom.example/media/1', aeskey: 'k'.repeat(43) },
    },
  };
  assert.deepEqual(incoming(imageFrame, 'owner'), {
    id: 'm-img',
    verifiedAudience: { sender: 'owner', kind: 'private' },
    chat: 'owner',
    text: '',
    remoteImages: [{ kind: 'image', url: 'https://wecom.example/media/1', aeskey: 'k'.repeat(43) }],
  });

  const mixedFrame = {
    cmd: 'aibot_msg_callback',
    body: {
      msgid: 'm-mix',
      chattype: 'single',
      msgtype: 'mixed',
      from: { userid: 'owner' },
      mixed: {
        msg_item: [
          { msgtype: 'text', text: { content: '看下截图' } },
          { msgtype: 'image', image: { url: 'https://wecom.example/media/2' } },
        ],
      },
    },
  };
  assert.deepEqual(incoming(mixedFrame, 'owner'), {
    id: 'm-mix',
    verifiedAudience: { sender: 'owner', kind: 'private' },
    chat: 'owner',
    text: '看下截图',
    remoteImages: [{ kind: 'image', url: 'https://wecom.example/media/2' }],
  });

  const fileAndQuoteFrame = {
    cmd: 'aibot_msg_callback',
    body: {
      msgid: 'm-quote',
      chattype: 'single',
      msgtype: 'file',
      from: { userid: 'owner' },
      file: { url: 'https://wecom.example/file/1', filename: 'error.log' },
      quote: {
        msgtype: 'image',
        image: { url: 'https://wecom.example/media/quoted' },
      },
    },
  };
  assert.deepEqual(incoming(fileAndQuoteFrame, 'owner'), {
    id: 'm-quote',
    verifiedAudience: { sender: 'owner', kind: 'private' },
    chat: 'owner',
    text: '',
    remoteImages: [
      { kind: 'image', url: 'https://wecom.example/media/quoted' },
      { kind: 'file', url: 'https://wecom.example/file/1', name: 'error.log' },
    ],
  });

  const key = randomBytes(32);
  const aeskey = key.toString('base64').replace(/=+$/, '');
  const plain = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);

  assert.deepEqual(decryptWeComMedia(encrypted, aeskey), plain);
  const attachments = await downloadWeComImages(
    [{ kind: 'image', url: 'https://wecom.example/media/1', aeskey }],
    async () => new Response(encrypted, { status: 200 }),
  );
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].kind, 'image');
  assert.deepEqual(attachments[0].data, plain);
  await assert.rejects(
    downloadWeComImages([{ kind: 'image', url: 'http://wecom.example/media/1' }]),
    /HTTPS/,
  );
});

test('WeCom uploads images with the AI Bot chunked protocol and degrades gracefully', async () => {
  const { createHash } = await import('node:crypto');
  const { WeCom } = await import('../dist/channels/wecom/client.js');
  const base = await mkdtemp(join(tmpdir(), 'rig-wecom-upload-'));
  const data = Buffer.alloc(512 * 1024 + 7, 0x5a);
  const imagePath = join(base, 'shot.png');
  await writeFile(imagePath, data);

  const frames = [];
  let uploadFailure;
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  server.on('connection', socket => {
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      frames.push(frame);
      const reply = { cmd: frame.cmd, headers: { req_id: frame.headers.req_id }, errcode: 0, body: {} };
      if (uploadFailure && frame.cmd.startsWith('aibot_upload_media')) {
        reply.errcode = uploadFailure;
      } else if (frame.cmd === 'aibot_upload_media_init') {
        reply.body = { upload_id: 'upload-1' };
      } else if (frame.cmd === 'aibot_upload_media_finish') {
        reply.body = { media_id: 'media-1' };
      }
      socket.send(JSON.stringify(reply));
    });
  });
  const { port } = server.address();
  const client = new WeCom(`ws://127.0.0.1:${port}`);
  let markReady;
  const ready = new Promise(resolve => { markReady = resolve; });
  const done = client.run('bot-id', 'secret', 'user1', () => {}, markReady);
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  try {
    await ready;
    await client.notify('user1', 'hi', { images: [imagePath] });

    assert.deepEqual(frames.map(frame => frame.cmd).slice(0, 7), [
      'aibot_subscribe',
      'aibot_send_msg',
      'aibot_upload_media_init',
      'aibot_upload_media_chunk',
      'aibot_upload_media_chunk',
      'aibot_upload_media_finish',
      'aibot_send_msg',
    ]);
    const markdown = frames[1].body;
    assert.equal(markdown.msgtype, 'markdown');
    assert.equal(markdown.chatid, 'user1');
    assert.equal(markdown.markdown.content, 'hi');

    const init = frames[2].body;
    assert.deepEqual(init, {
      type: 'image',
      filename: 'shot.png',
      total_size: data.length,
      total_chunks: 2,
      md5: createHash('md5').update(data).digest('hex'),
    });
    const chunks = frames.filter(frame => frame.cmd === 'aibot_upload_media_chunk');
    assert.deepEqual(chunks.map(frame => frame.body.chunk_index), [0, 1]);
    assert.ok(chunks.every(frame => frame.body.upload_id === 'upload-1'));
    assert.deepEqual(
      Buffer.concat(chunks.map(frame => Buffer.from(frame.body.base64_data, 'base64'))),
      data,
    );
    assert.deepEqual(frames[5].body, { upload_id: 'upload-1' });
    const imageSend = frames[6].body;
    assert.equal(imageSend.chatid, 'user1');
    assert.equal(imageSend.msgtype, 'image');
    assert.equal(imageSend.image.media_id, 'media-1');

    uploadFailure = 40001;
    await client.notify('user1', 'upload fails', { images: [imagePath] });
    uploadFailure = undefined;
    await client.notify('user1', 'missing image', { images: [join(base, 'missing.png')] });

    const imageSends = frames.filter(frame => frame.cmd === 'aibot_send_msg' && frame.body?.msgtype === 'image');
    assert.equal(imageSends.length, 1);
    assert.equal(warnings.length, 2);
  } finally {
    console.warn = originalWarn;
    client.close();
    await done.catch(() => {});
    await new Promise(resolve => server.close(resolve));
    await rm(base, { recursive: true, force: true });
  }
});

test('WeCom reply capability sends a throttled stream with the callback req_id', async () => {
  const { WeCom } = await import('../dist/channels/wecom/client.js');
  const frames = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  let peer;
  server.on('connection', socket => {
    peer = socket;
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      frames.push(frame);
      socket.send(JSON.stringify({ cmd: frame.cmd, headers: { req_id: frame.headers.req_id }, errcode: 0, body: {} }));
    });
  });
  const { port } = server.address();
  const client = new WeCom(`ws://127.0.0.1:${port}`);
  let received;
  let markReady;
  const ready = new Promise(resolve => { markReady = resolve; });
  const done = client.run('bot-id', 'secret', 'user1', message => { received = message; }, markReady);
  try {
    await ready;
    peer.send(JSON.stringify({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'inbound-req' },
      body: { msgid: 'message-1', chatid: 'user1', chattype: 'single', msgtype: 'text', from: { userid: 'user1' }, text: { content: 'hello' } },
    }));
    const deadline = Date.now() + 3000;
    while (!received && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(received?.reply);
    const session = received.reply.createSession();
    session.publish({ type: 'text_delta', delta: '你好', text: '你好', revision: 1 });
    session.publish({ type: 'text_delta', delta: '，世界', text: '你好，世界', revision: 2 });
    const updateDeadline = Date.now() + 5000;
    while (!frames.some(frame => frame.cmd === 'aibot_respond_msg') && Date.now() < updateDeadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await session.complete({ text: '你好，世界', revision: 3 });
    const streamFrames = frames.filter(frame => frame.cmd === 'aibot_respond_msg');
    assert.ok(streamFrames.length >= 1);
    assert.ok(streamFrames.every(frame => frame.headers.req_id === 'inbound-req'));
    assert.equal(new Set(streamFrames.map(frame => frame.body.stream.id)).size, 1);
    assert.equal(streamFrames.at(-1).body.stream.content, '你好，世界');
    assert.equal(streamFrames.at(-1).body.stream.finish, true);
    assert.ok(streamFrames.some(frame => frame.body.stream.finish === false));
  } finally {
    client.close();
    await done.catch(() => {});
    await new Promise(resolve => server.close(resolve));
  }
});

test('workspace registration and candidate activation use a separate state directory', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-setup-'));
  try {
    const root = join(base, 'work');
    const env = { ...process.env, RIG_HOME: join(base, 'private') };
    await mkdir(join(root, '.rig'), { recursive: true });
    await writeFile(join(root, '.rig', 'Dockerfile'), 'FROM node:22-bookworm\n');
    await writeFile(join(root, '.rig', 'sandbox.json'), JSON.stringify({ version: 1, dockerfile: '.rig/Dockerfile' }));
    await symlink(base, join(root, 'outside'));
    await assert.rejects(confined(root, 'outside'), /超出工作区/);
    function rig(...args) {
      return spawnSync(process.execPath, ['dist/cli.js', ...args], { env, encoding: 'utf8' });
    }
    assert.equal(rig('workspace', 'add', 'unsafe', base).status, 1);
    assert.equal(rig('workspace', 'add', 'demo', root).status, 0);
    assert.equal(rig('workspace', 'activate', 'demo').status, 0);
  } finally { await rm(base, { recursive: true }); }
});

test('workspace status does not start a stopped development container', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-status-'));
  try {
    const root = join(base, 'work');
    const bin = join(base, 'bin');
    const log = join(base, 'docker.log');
    const env = { ...process.env, RIG_HOME: join(base, 'private'), PATH: `${bin}:${process.env.PATH}`, RIG_TEST_LOG: log };
    await mkdir(bin);
    await mkdir(join(root, '.rig'), { recursive: true });
    await writeFile(join(root, '.rig', 'Dockerfile'), 'FROM alpine:3\n');
    await writeFile(join(root, '.rig', 'sandbox.json'), JSON.stringify({
      version: 1, dockerfile: '.rig/Dockerfile',
      app: { cwd: '.', start: ['true'], stop: ['true'], health: ['true'] },
    }));
    await writeFile(join(bin, 'docker'), `#!/usr/bin/env node
require('node:fs').appendFileSync(process.env.RIG_TEST_LOG, process.argv[2] + '\\n');
if (process.argv[2] === 'inspect') console.log('false');
else process.exitCode = 1;
`, { mode: 0o700 });
    const rig = (...args) => spawnSync(process.execPath, ['dist/cli.js', 'workspace', ...args], { env, encoding: 'utf8' });
    assert.equal(rig('add', 'demo', root).status, 0);
    assert.equal(rig('activate').status, 0);
    const status = rig('status');
    assert.equal(status.status, 0, status.stderr);
    assert.doesNotMatch(status.stdout, /应用 未就绪/);
    const { readFile } = await import('node:fs/promises');
    assert.match(await readFile(log, 'utf8'), /^(inspect\n)+$/);
  } finally { await rm(base, { recursive: true }); }
});

test('pairing accepts only a matching greeting within the pairing window from a private sender', async () => {
  const { pairOwner } = await import('../dist/channels/wecom/setup.js');
  const frame = { cmd: 'aibot_msg_callback', body: {
    msgid: 'm', chatid: 'chat', chattype: 'single', msgtype: 'text',
    from: { userid: 'owner' }, text: { content: 'hi rig' },
  } };
  const privateMessage = incoming(frame, undefined);
  for (const text of ['hi rig', 'hi,rig', 'Hi_rig', 'HI，RIG', 'hi-rig', '  Ｈｉ， Ｒｉｇ  ']) {
    assert.equal(pairOwner({ ...privateMessage, text }, 2000, 1000), 'owner');
  }
  for (const text of ['hirig', 'hi rig 帮我查一下', '我刚发了 hi rig', 'hello rig']) {
    assert.equal(pairOwner({ ...privateMessage, text }, 2000, 1000), undefined);
  }
  assert.equal(pairOwner(privateMessage, 2000, 2000), undefined);
  assert.equal(incoming({ ...frame, body: { ...frame.body, chattype: 'group' } }, undefined), undefined);
});

test('WeCom QR setup prints a link and polls for credentials without printing them', async () => {
  const { scanWeCom } = await import('../dist/channels/wecom/qr.js');
  const output = [];
  const requests = [];
  const payloads = [
    { scode: 'test+code', auth_url: 'https://work.weixin.qq.com/scan' },
    { status: 'pending' },
    { status: 'success', bot_info: { botid: 'demo-bot', secret: 'private-test-secret' } },
  ];
  const request = async url => {
    requests.push(url);
    return Response.json({ data: payloads.shift() });
  };
  const result = await scanWeCom(new AbortController().signal, line => output.push(line), request, async () => {});
  assert.deepEqual(result, { botId: 'demo-bot', secret: 'private-test-secret' });
  assert.equal(requests[0].pathname, '/ai/qc/generate');
  assert.equal(requests[2].searchParams.get('scode'), 'test+code');
  assert.match(output.join('\n'), /https:\/\/work\.weixin\.qq\.com\/ai\/qc\/gen\?source=wecom-cli&scode=test%2Bcode/);
  assert.doesNotMatch(output.join('\n'), /private-test-secret/);
});

test('sandbox and application registrations are activated independently', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-layout-'));
  try {
    const root = join(base, 'work');
    const env = { ...process.env, RIG_HOME: join(base, 'state') };
    await mkdir(join(root, '.rig', 'sandbox'), { recursive: true });
    await mkdir(join(root, 'dev', 'data'), { recursive: true });
    await mkdir(join(root, 'code'));
    await writeFile(join(root, '.rig', 'sandbox', 'Dockerfile'), 'FROM alpine:3\n');
    await writeFile(join(root, '.rig', 'sandbox', 'sandbox.json'), JSON.stringify({
      version: 1, dockerfile: '.rig/sandbox/Dockerfile', protectedPaths: ['code/data'],
    }));
    const app = { cwd: 'code', start: ['true'], stop: ['true'], health: ['true'] };
    await writeFile(join(root, 'dev', 'app.json'), JSON.stringify(app));
    const rig = (...args) => spawnSync(process.execPath, ['dist/cli.js', 'workspace', ...args], { env, encoding: 'utf8' });
    assert.equal(rig('add', 'demo', root).status, 0);
    const activated = rig('activate');
    assert.equal(activated.status, 0, activated.stderr);
    const { readFile } = await import('node:fs/promises');
    const active = JSON.parse(await readFile(join(env.RIG_HOME, 'workspaces', 'demo', 'sandbox.json'), 'utf8'));
    assert.equal(active.app, undefined);
    await assert.rejects(readFile(join(env.RIG_HOME, 'workspaces', 'demo', 'app.json')), { code: 'ENOENT' });
    assert.equal(rig('app-activate').status, 0);
    assert.deepEqual(JSON.parse(await readFile(join(env.RIG_HOME, 'workspaces', 'demo', 'app.json'), 'utf8')), app);
    assert.equal(rig('activate').status, 0);
    assert.deepEqual(JSON.parse(await readFile(join(env.RIG_HOME, 'workspaces', 'demo', 'app.json'), 'utf8')), app);
    await mkdir(join(root, 'code', 'data'), { recursive: true });
    const started = rig('start');
    assert.equal(started.status, 1);
    assert.match(started.stderr, /code\/data/);
  } finally { await rm(base, { recursive: true }); }
});

test('start handles local input and records startup failure without a chat binding', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-local-start-'));
  try {
    const root = join(base, 'work');
    const state = join(base, 'state');
    const bin = join(base, 'bin');
    await mkdir(root);
    await mkdir(bin);
    await mkdir(join(state, 'workspaces', 'demo'), { recursive: true });
    await writeFile(join(state, 'workspaces', 'demo', 'sandbox.json'), '{"version":1}');
    await writeFile(join(state, 'config.json'), JSON.stringify({ main: 'claude', current: 'demo', agents: ['claude'], workspaces: { demo: root } }));
    await writeFile(join(bin, 'docker'), '#!/bin/sh\necho PRIVATE_BUILD_OUTPUT >&2\nexit 1\n', { mode: 0o700 });
    await writeFile(join(bin, 'claude'), `#!/bin/sh
cat >/dev/null
printf '%s\\n' '{"type":"result","session_id":"test","result":"LOCAL_REPLY"}'
`, { mode: 0o700 });
    const env = { ...process.env, RIG_HOME: state, PATH: `${bin}:${process.env.PATH}` };
    const rig = (args, input) => spawnSync(process.execPath, ['dist/cli.js', ...args], { env, input, encoding: 'utf8', timeout: 10000 });
    const started = rig(['start'], 'PRIVATE_CHAT_MESSAGE\n');
    assert.match(started.stdout, /正在检查沙盒配置/);
    assert.equal(started.status, 0, started.stderr);
    const {version} = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.ok(started.stdout.includes(`Rig ${version} · 当前工作区 demo`));
    assert.match(started.stdout, /Furiosa > .*LOCAL_REPLY/);
    const logs = rig(['logs']);
    assert.equal(logs.status, 0, logs.stderr);
    assert.ok(logs.stdout.includes(`Rig ${version} 启动`));
    assert.match(logs.stdout, /沙盒准备失败/);
    assert.doesNotMatch(logs.stdout, /PRIVATE_CHAT_MESSAGE|PRIVATE_BUILD_OUTPUT|LOCAL_REPLY/);
  } finally { await rm(base, { recursive: true }); }
});

test('sandbox planner runs read-only at ws.root, validates WORKDIR, and keeps dev/app.json untouched', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-sandbox-plan-'));
  try {
    const root = join(base, 'work');
    const bin = join(base, 'bin');
    const state = join(base, 'state');
    const appPath = join(root, 'dev', 'app.json');
    const env = { ...process.env, RIG_HOME: state, PATH: `${bin}:${process.env.PATH}` };
    const { readFile } = await import('node:fs/promises');
    await mkdir(bin);
    await mkdir(state);
    await mkdir(join(root, 'code'), { recursive: true });
    await mkdir(join(root, 'dev', 'lcp4'), { recursive: true });
    const start = join(root, 'dev', 'lcp4', 'start.sh');
    await writeFile(start, '#!/bin/sh\n# host Compose entry\n');
    await writeFile(join(state, 'config.json'), JSON.stringify({ main: 'claude', current: 'demo', agents: ['claude'], workspaces: { demo: root } }));
    await writeFile(join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
(async () => {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  if (!prompt.includes('code/app 对应 /workspace/app')) throw Error('Missing mount boundary instruction');
  const spec = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--mcp-config') + 1])).mcpServers.rig;
  const { url, token } = JSON.parse(fs.readFileSync(spec.args.at(-1)));
  const response = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify({
    id: 1, method: 'tools/call', params: { name: 'sandbox_propose', arguments: {
      dockerfile: 'FROM alpine:3\\nRUN npm install -g @anthropic-ai/claude-code\\nWORKDIR ' + process.env.TEST_IMAGE_CWD,
      summary: '复用 dev/lcp4/start.sh；' + '验证方案。'.repeat(300) + '宿主机入口未接入自动启停',
    } },
  }) });
  const result = await response.json();
  if (result.error) throw Error(result.error.message);
  console.log(JSON.stringify({ type: 'result', session_id: 'test', result: 'ok' }));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`, { mode: 0o700 });
    const plan = (imageCwd = '/workspace/lcp4') => spawnSync(process.execPath, ['dist/cli.js', 'workspace', 'init'], {
      env: { ...env, TEST_IMAGE_CWD: imageCwd }, encoding: 'utf8', timeout: 10000,
    });
    const wrongMount = plan('/workspace/code/lcp4');
    assert.equal(wrongMount.status, 1);
    assert.match(wrongMount.stderr, /code\/<项目> → \/workspace\/<项目>/);
    const created = plan('/workspace/lcp4');
    assert.equal(created.status, 0, created.stderr);
    assert.match(created.stdout, /宿主机入口未接入自动启停\n开发沙盒已自动启用/);
    await assert.rejects(readFile(appPath), { code: 'ENOENT' });
    const maintained = '{"cwd":"code","start":["maintained"],"stop":["true"],"health":["true"]}\n';
    await writeFile(appPath, maintained);
    const rig = (...args) => spawnSync(process.execPath, ['dist/cli.js', 'workspace', ...args], { env, encoding: 'utf8' });
    assert.equal(rig('activate').status, 0);
    assert.equal(rig('app-activate').status, 0);
    assert.equal(JSON.parse(await readFile(join(state, 'workspaces', 'demo', 'app.json'), 'utf8')).cwd, 'code');
    const reused = plan('/workspace/lcp4');
    assert.equal(reused.status, 0, reused.stderr);
    assert.equal(await readFile(appPath, 'utf8'), maintained);
    assert.equal(await readFile(start, 'utf8'), '#!/bin/sh\n# host Compose entry\n');
    assert.match(await readFile(join(root, 'dev', 'sandbox-plan.json'), 'utf8'), /宿主机入口未接入自动启停/);
  } finally { await rm(base, { recursive: true }); }
});


test('workspace doctor distinguishes Docker query failure from a missing container', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-docker-status-'));
  try {
    const env = { ...process.env, RIG_HOME: join(dir, 'state'), PATH: `${dir}:${process.env.PATH}` };
    await mkdir(join(env.RIG_HOME, 'workspaces', 'demo'), { recursive: true });
    await writeFile(join(env.RIG_HOME, 'config.json'), JSON.stringify({ current: 'demo', workspaces: { demo: dir }, agents: ['codex'] }));
    await writeFile(join(env.RIG_HOME, 'workspaces', 'demo', 'sandbox.json'), '{"version":1}');
    await writeFile(join(dir, 'docker'), '#!/bin/sh\necho "$RIG_TEST_DOCKER_ERROR" >&2\nexit 1\n', { mode: 0o700 });
    const rig = (action, dockerError) => spawnSync(process.execPath, ['dist/cli.js', 'workspace', action], {
      env: { ...env, RIG_TEST_DOCKER_ERROR: dockerError }, encoding: 'utf8', timeout: 5000,
    });
    const denied = rig('doctor', 'permission denied while trying to connect to the Docker daemon socket');
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /无法查询 Docker/);
    assert.doesNotMatch(denied.stderr, /开发容器未运行/);
    assert.match(rig('status', 'permission denied').stdout, /状态未知（无法查询 Docker）/);
    const missing = rig('doctor', 'Error: No such object: rig-demo');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /开发容器未运行/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
