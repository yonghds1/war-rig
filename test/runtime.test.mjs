import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agentArgs, runAgent } from '../dist/agents/runtime.js';

test('passes an explicit session ID to each CLI', () => {
  assert.deepEqual(agentArgs('codex', 'existing'), ['exec', 'resume', '--skip-git-repo-check', '--json', 'existing', '-']);
  assert.deepEqual(agentArgs('claude', 'existing').slice(-2), ['--resume', 'existing']);
});

test('reads the prompt through stdin and extracts the new session', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'rig-test-'));
  try {
    const executable = join(cwd, 'fake-agent');
    await writeFile(executable, `#!/usr/bin/env node
let prompt = '';
process.stdin.on('data', chunk => prompt += chunk);
process.stdin.on('end', () => {
  if (prompt !== 'test prompt') process.exit(1);
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'new-session' }));
});
`, { mode: 0o700 });
    const events = [];
    assert.equal(await runAgent({ provider: 'codex', executable, cwd, prompt: 'test prompt' },
      event => events.push(event)), 'new-session');
    assert.equal(events.length, 1);
  } finally {
    await rm(cwd, { recursive: true });
  }
});

test('Claude result errors fail even when the process exits successfully', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'rig-test-'));
  try {
    const executable = join(cwd, 'fake-claude');
    await writeFile(executable, `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-session' }));
  console.log(JSON.stringify({ type: 'result', is_error: process.argv.includes('--resume') }));
});
`, { mode: 0o700 });
    const request = { provider: 'claude', executable, cwd, prompt: 'test prompt' };
    const sessionId = await runAgent(request);
    assert.equal(sessionId, 'claude-session');
    await assert.rejects(runAgent({ ...request, sessionId }), /claude 执行失败/);
  } finally {
    await rm(cwd, { recursive: true });
  }
});

test('passes image flags to codex and stream-json base64 payload to claude', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'rig-img-agent-'));
  try {
    const imgPath = join(cwd, 'shot.png');
    await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const codexBin = join(cwd, 'fake-codex');
    await writeFile(codexBin, `#!/usr/bin/env node
const idx = process.argv.indexOf('-i');
if (idx < 0 || process.argv[idx + 1] !== '/rig-agent/attachments/shot.png') process.exit(2);
process.stdin.resume();
process.stdin.on('end', () => console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-img' })));
`, { mode: 0o700 });
    assert.equal(await runAgent({
      provider: 'codex',
      executable: codexBin,
      cwd,
      prompt: 'inspect image',
      images: [{ path: '/rig-agent/attachments/shot.png', hostPath: imgPath, mimeType: 'image/png' }],
    }), 'codex-img');

    const claudeBin = join(cwd, 'fake-claude');
    await writeFile(claudeBin, `#!/usr/bin/env node
if (!process.argv.includes('--input-format') || !process.argv.includes('stream-json')) process.exit(2);
let body = '';
process.stdin.on('data', c => body += c);
process.stdin.on('end', () => {
  const msg = JSON.parse(body.trim());
  if (msg.type !== 'user' || msg.message.content[0].type !== 'image' || msg.message.content[0].source.media_type !== 'image/png') process.exit(3);
  if (msg.message.content[1].text !== 'inspect image') process.exit(4);
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-img' }));
});
`, { mode: 0o700 });
    assert.equal(await runAgent({
      provider: 'claude',
      executable: claudeBin,
      cwd,
      prompt: 'inspect image',
      images: [{ path: '/rig-agent/attachments/shot.png', hostPath: imgPath, mimeType: 'image/png' }],
    }), 'claude-img');
  } finally {
    await rm(cwd, { recursive: true });
  }
});

test('runAgent surfaces JSON turn.failed and error messages when stderr is empty', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'rig-err-detail-'));
  try {
    const codexBin = join(cwd, 'fake-codex-err');
    await writeFile(codexBin, `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'upstream 429 rate limit' } }));
  process.exit(1);
});
`, { mode: 0o700 });
    await assert.rejects(
      runAgent({ provider: 'codex', executable: codexBin, cwd, prompt: 'test' }),
      /codex 执行失败（退出码 1）：upstream 429 rate limit/,
    );
  } finally {
    await rm(cwd, { recursive: true });
  }
});
