import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

const image = process.env.RIG_REAL_CODEX_IMAGE;
const native = process.env.RIG_TEST_NATIVE_USERNS === "1";
test(`real Codex executes with ${native ? 'native user namespaces' : 'guarded Docker boundary'}`,  { skip: !image, timeout: 90000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'rig-docker-boundary-'));
  const name = `codex-boundary-${process.pid}-${native ? "native" : "external"}`;
  const ws = { name, root };
  const original = { ...process.env };
  const marker = randomUUID();
  const command = (native ? 'if touch /rig-agent/should-deny 2>/dev/null; then echo OUTSIDE_WRITE; exit 1; fi; ' : '') + 'set -e; test ! -e /var/run/docker.sock; test ! -e /workspace/dev; cat /workspace/AGENTS.md; printf TEST_WRITTEN > /workspace/result.txt; grep -qx TEST_WRITTEN /workspace/result.txt; echo CHECK_PASSED';
  const results = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/responses');
      assert.equal(req.headers.authorization, 'Bearer fixture-only');
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const body = JSON.parse(Buffer.concat(chunks));
      const tool = body.tools.find(entry => ['shell', 'shell_command', 'exec_command'].includes(entry.name ?? entry.type));
      const output = body.input.find(entry => entry.type === 'function_call_output' && entry.call_id === 'call_fixture');
      const text = typeof output?.output === 'string' ? output.output : JSON.stringify(output?.output ?? '');
      if (output) results.push(text);
      const args = tool?.name === 'shell' || tool?.type === 'local_shell' ? { command: ['sh', '-c', command] } : { cmd: command, command };
      const item = output ? { type: 'message', id: 'msg_fixture', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }], status: 'completed' }
        : { type: 'function_call', id: 'fc_fixture', name: tool?.name ?? 'shell', call_id: 'call_fixture', arguments: JSON.stringify(args), status: 'completed' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = (type, fields) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
      const response = { id: output ? 'resp_done' : 'resp_start', object: 'response', model: body.model, status: 'completed', output: [item] };
      emit('response.created', { response: { ...response, status: 'in_progress', output: [] } });
      emit('response.output_item.added', { output_index: 0, item });
      emit('response.output_item.done', { output_index: 0, item });
      emit('response.completed', { response });
      res.end();
    } catch (error) { res.writeHead(500).end(String(error)); }
  });
  const docker = args => execFileSync('docker', args, { encoding: 'utf8', timeout: 15000 });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    process.env.RIG_HOME = join(root, 'state');
    process.env.CODEX_HOME = join(root, 'codex');
    await mkdir(process.env.CODEX_HOME);
    const { agentLaunch, prepare, stateDir, container } = await import('../dist/sandbox/index.js');
    const { runAgent } = await import('../dist/agents/runtime.js');
    await mkdir(stateDir(ws), { recursive: true });
    await mkdir(join(root, 'code'));
    await mkdir(join(root, 'dev'));
    await writeFile(join(root, 'code', 'AGENTS.md'), marker);
    await writeFile(join(stateDir(ws), 'sandbox.json'), '{"version":1}');
    const config = join(process.env.RIG_HOME, 'config.json');
    await writeFile(config, JSON.stringify({ reuseHostCodex: true, ...(native ? { workspaceCodexNativeUserns: { [name]: true } } : { workspaceCodexDockerBoundary: { [name]: true } }) }));
    await writeFile(join(process.env.CODEX_HOME, 'config.toml'), `model="fixture"\nmodel_provider="fixture"\n[model_providers.fixture]\nbase_url="http://127.0.0.1:${server.address().port}/v1"\nexperimental_bearer_token="fixture-only"\n`);
    docker(['tag', image, `rig-${name}:dev`]);
    // An existing but unrestricted object must not get the external-sandbox flag.
    docker(['run', '-d', '--name', container(ws), '--entrypoint', 'sleep', image, '60']);
    await assert.rejects(agentLaunch(ws, 'codex'), native ? /容器未应用所选 seccomp/ : /外层隔离检查未通过/);
    docker(['rm', '-f', container(ws)]);
    await prepare(ws);
    const actual = docker(['inspect', '-f', '{{.Id}}', container(ws)]).trim();
    const launch = await agentLaunch(ws, 'codex', [], true);
    assert.equal(launch.launcher.at(-1), native ? container(ws) : actual);
    assert.equal(launch.options.includes('--dangerously-bypass-approvals-and-sandbox'), !native);
    if (native) assert.ok(launch.options.includes('workspace-write'));
    try { await runAgent({ provider: 'codex', cwd: stateDir(ws), ...launch, prompt: 'Read and verify the test workspace.', signal: AbortSignal.timeout(45000) }); }
    finally { await launch.close(); }
    assert.ok(results.some(text => text.includes(marker) && text.includes('CHECK_PASSED')), JSON.stringify(results));
    assert.equal(await readFile(join(root, 'code', 'result.txt'), 'utf8'), 'TEST_WRITTEN');
    await writeFile(config, JSON.stringify({ reuseHostCodex: true }));
    const baseline = await agentLaunch(ws, 'codex');
    assert.ok(!baseline.options.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.notEqual(baseline.profileId, launch.profileId);
  } finally {
    try { docker(['rm', '-f', `rig-${name}`]); } catch {}
    try { docker(['image', 'rm', `rig-${name}:dev`]); } catch {}
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    process.env = original;
    await rm(root, { recursive: true, force: true });
  }
});
