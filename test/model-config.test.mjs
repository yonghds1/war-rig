import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

test('model defaults, individual overrides, and CLI management work end-to-end', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'rig-model-cfg-'));
  const before = { ...process.env };
  const rigHome = join(root, 'rig-home');
  const codexHome = join(root, 'codex-home');
  await mkdir(rigHome, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  process.env.RIG_HOME = rigHome;
  process.env.CODEX_HOME = codexHome;

  const { Runtime } = await import('../dist/runtime/index.js');
  const cliPath = new URL('../dist/cli.js', import.meta.url).pathname;

  try {
    await t.test('CLI manages model aliases, defaults, role unbind, and workspace session-reset', async () => {
      const wsDir = join(root, 'cli-ws');
      await mkdir(join(wsDir, 'code'), { recursive: true });
      await mkdir(join(rigHome, 'workspaces', 'cli-ws'), { recursive: true });
      await writeFile(join(rigHome, 'config.json'), JSON.stringify({
        main: 'codex',
        mainVerified: ['codex'],
        agents: ['codex'],
        current: 'cli-ws',
        workspaces: { 'cli-ws': wsDir },
      }));

      const rig = (...args) => spawnSync(process.execPath, [cliPath, ...args], {
        cwd: wsDir,
        env: { ...process.env, RIG_HOME: rigHome },
        encoding: 'utf8',
      });

      assert.equal(rig('model', 'add', 'codex', 'fast', 'model/fast').status, 0);
      assert.equal(rig('model', 'add', 'codex', 'deep', 'model/deep').status, 0);
      assert.equal(rig('model', 'default', 'codex', 'fast').status, 0);
      let cfg = JSON.parse(await readFile(join(rigHome, 'config.json'), 'utf8'));
      assert.equal(cfg.defaultModels.codex, 'fast');

      assert.equal(rig('role', 'bind', 'developer', 'codex', 'deep').status, 0);
      assert.equal(rig('model', 'remove', 'codex', 'deep').status, 1);

      assert.equal(rig('role', 'unbind', 'developer').status, 0);
      assert.equal(rig('model', 'remove', 'codex', 'deep').status, 0);

      const listRes = rig('model', 'list');
      assert.equal(listRes.status, 0, listRes.stderr);
      assert.match(listRes.stdout, /default\s+codex\s+model\/fast \(别名 fast\)/);
      assert.match(listRes.stdout, /codex\s+fast\s+model\/fast/);

      assert.equal(rig('model', 'default', 'codex', 'direct/model-v2').status, 0);
      cfg = JSON.parse(await readFile(join(rigHome, 'config.json'), 'utf8'));
      assert.equal(cfg.defaultModels.codex, 'direct/model-v2');

      assert.equal(rig('model', 'default', 'codex', 'clear').status, 0);
      cfg = JSON.parse(await readFile(join(rigHome, 'config.json'), 'utf8'));
      assert.equal(cfg.defaultModels, undefined);

      const sessionPath = join(rigHome, 'workspaces', 'cli-ws', 'session.json');
      await writeFile(sessionPath, JSON.stringify({ id: 'old', provider: 'codex' }));
      assert.equal(rig('workspace', 'session-reset', 'cli-ws').status, 0);
      assert.equal(existsSync(sessionPath), false);
    });

    await t.test('Runtime honors precedence: dispatch/role override > defaultModels > CLI default', async () => {
      const dir = join(root, 'runtime-ws');
      const wsDir = join(dir, 'ws');
      const wsState = join(rigHome, 'workspaces', 'rt-ws');
      const binDir = join(dir, 'bin');
      const rpcLog = join(dir, 'rpc.jsonl');
      const childArgsLog = join(dir, 'child-args.jsonl');
      let runtime;

      try {
        await mkdir(wsState, { recursive: true });
        await mkdir(join(wsDir, 'code'), { recursive: true });
        await mkdir(binDir, { recursive: true });
        await writeFile(join(wsState, 'agents.json'), JSON.stringify({ id: 'fixture-id', agents: ['codex'] }));
        await writeFile(join(codexHome, 'config.toml'), 'model = "native-toml-should-be-left-to-codex"\n');

        await writeFile(join(binDir, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const mcpArg = process.argv.find(a => a.startsWith('mcp_servers.rig.args='));
const mcpArgs = mcpArg ? JSON.parse(mcpArg.slice('mcp_servers.rig.args='.length)) : [];
const connFile = mcpArgs.at(-1);
async function call(name, args) {
  const conn = JSON.parse(fs.readFileSync(connFile, 'utf8'));
  const r = await fetch(conn.url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + conn.token },
    body: JSON.stringify({ id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
}
let seq = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method: req.method, params: req.params }) + '\\n');
  if (req.method === 'initialize') {
    console.log(JSON.stringify({ id: req.id, result: { userAgent: 'mock' } }));
  } else if (req.method === 'thread/start') {
    seq++;
    console.log(JSON.stringify({ id: req.id, result: { thread: { id: 'thr-' + seq } } }));
  } else if (req.method === 'thread/resume') {
    console.log(JSON.stringify({ id: req.id, result: { thread: { id: req.params.threadId } } }));
  } else if (req.method === 'turn/start') {
    const text = req.params.input[0].text;
    const replyOk = reply => {
      console.log(JSON.stringify({ id: req.id, result: { turn: { id: 'turn-1', status: 'inProgress' } } }));
      console.log(JSON.stringify({ method: 'item/completed', params: { threadId: req.params.threadId, turnId: 'turn-1', item: { type: 'agentMessage', text: reply } } }));
      console.log(JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } }));
    };
    if (text.endsWith('dispatch-default') || text.endsWith('dispatch-explicit')) {
      const args = text.endsWith('dispatch-explicit')
        ? { agent: 'codex', task: 'run explicit', model: 'explicit' }
        : { agent: 'codex', task: 'run default' };
      call('dispatch', args).then(() => replyOk('dispatched:' + (req.params.model ?? 'native'))).catch(err => {
        console.log(JSON.stringify({ id: req.id, error: { message: err.message } }));
      });
      return;
    }
    replyOk('ok:' + (req.params.model ?? 'native'));
  }
});
`, { mode: 0o700 });

        await writeFile(join(binDir, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'inspect') console.log(args[2]?.includes('State.Running}}') && !args[2]?.includes('.Id') ? 'true' : 'fixture-id');
else if (args[0] === 'exec' && args[1] === '-i') {
  fs.appendFileSync(${JSON.stringify(childArgsLog)}, JSON.stringify(args) + '\\n');
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'child-1' }));
}
`, { mode: 0o700 });

        process.env.PATH = `${binDir}${delimiter}${before.PATH}`;

        // 1. Neither defaultModels nor roleModels configured -> omit model, use Codex native default.
        const replies = [];
        const baseConfig = {
          current: 'rt-ws',
          main: 'codex',
          agents: ['codex'],
          models: { codex: { def: 'default/codex-model', explicit: 'explicit/codex-model', mainonly: 'main/codex-model' } },
          workspaces: { 'rt-ws': wsDir },
        };
        runtime = new Runtime(baseConfig, async (_c, text) => { replies.push(text); });
        await runtime.receive({ id: 'm1', chat: 'c1', text: 'hello' });
        assert.equal(replies.at(-1), '[rt-ws] ok:native');
        let saved = JSON.parse(await readFile(join(wsState, 'session-local.json'), 'utf8'));
        assert.equal(saved.model, undefined);
        await runtime.close();

        // 2. defaultModels.codex set -> main session and unbound dispatch use default/codex-model; explicit dispatch overrides it.
        runtime = new Runtime({
          ...baseConfig,
          defaultModels: { codex: 'def' },
        }, async (_c, text) => { replies.push(text); });
        await runtime.receive({ id: 'm2', chat: 'c1', text: 'dispatch-default' });
        await runtime.idle();
        assert.ok(replies.includes('[rt-ws] dispatched:default/codex-model'));
        saved = JSON.parse(await readFile(join(wsState, 'session-local.json'), 'utf8'));
        assert.equal(saved.model, 'default/codex-model');

        await runtime.receive({ id: 'm3', chat: 'c1', text: 'dispatch-explicit' });
        await runtime.idle();
        await runtime.close();

        // 3. Individual roleModels.main overrides defaultModels.codex.
        runtime = new Runtime({
          ...baseConfig,
          defaultModels: { codex: 'def' },
          roleModels: { main: { provider: 'codex', alias: 'mainonly' } },
        }, async (_c, text) => { replies.push(text); });
        await runtime.receive({ id: 'm4', chat: 'c1', text: 'check main override' });
        assert.equal(replies.at(-1), '[rt-ws] ok:main/codex-model');
        saved = JSON.parse(await readFile(join(wsState, 'session-local.json'), 'utf8'));
        assert.equal(saved.model, 'main/codex-model');

        const invocations = (await readFile(childArgsLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
        assert.equal(invocations.length, 2);
        assert.ok(invocations[0].includes('--model') && invocations[0].includes('default/codex-model'));
        assert.ok(invocations[1].includes('--model') && invocations[1].includes('explicit/codex-model'));

        const events = (await readFile(rpcLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
        assert.equal(events[1].method, 'thread/start');
        assert.equal(events[1].params.model, undefined);
      } finally {
        await runtime?.close();
      }
    });
  } finally {
    process.env = before;
    await rm(root, { recursive: true, force: true });
  }
});
