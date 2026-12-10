import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

test('startup reports build phases; chat works but early dispatch is not queued', { timeout: 12000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'rig-progress-'));
  const state = join(root, 'state', 'workspaces', 'demo');
  const before = { ...process.env };
  let runtime;
  try {
    process.env.RIG_HOME = join(root, 'state');
    process.env.PATH = `${root}${delimiter}${before.PATH}`;
    process.env.FIXTURE_ROOT = root;
    // 固定参数位置的 Docker 替身不接收宿主额外的凭证环境参数。
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_BASE_URL;
    await mkdir(state, { recursive: true });
    await mkdir(join(root, 'code'));
    await writeFile(join(state, 'sandbox.json'), '{"version":1}');
    await writeFile(join(state, 'Dockerfile'), 'FROM scratch');
    await writeFile(join(root, 'docker'), `#!/bin/sh
case "$1" in
build)
  echo '#5 [2/3] RUN DO_NOT_EXPOSE' >&2
  while [ ! -e "$FIXTURE_ROOT/release" ]; do sleep 0.05; done
  echo '#5 DONE 1.2s' >&2
  ;;
image)
  if [ ! -e "$FIXTURE_ROOT/running" ]; then echo 'Error: No such image: rig-demo:dev' >&2; exit 1; fi
  echo '[{"Id":"fixture-image","Config":{}}]'
  ;;
run) touch "$FIXTURE_ROOT/running" ;;
inspect)
  [ -e "$FIXTURE_ROOT/running" ] || { echo "Error: No such object: rig-demo" >&2; exit 1; }
  case "$3" in
    '{{json .Mounts}}') printf '[{"Source":"%s/code","Destination":"/workspace"},{"Source":"%s/workspaces/demo/agent-home","Destination":"/rig-agent"}]\\n' "$FIXTURE_ROOT" "$RIG_HOME" ;;
    '{{.Image}}') echo fixture-image ;;
    '{{.State.Running}}') echo true ;;
    *) echo container-id ;;
  esac
  ;;
exec)
  if [ "$2" = '-i' ]; then
    cat >/dev/null
    if [ "$3" = 'rig-demo' ] && [ "$4" = 'claude' ]; then
      touch "$FIXTURE_ROOT/claude-checked"
      printf '%s\\n' '{"type":"result","session_id":"claude-child","result":"RIG_OK"}'
      exit 0
    fi
    printf '%s\\n' '{"type":"thread.started","thread_id":"child"}'
    if [ -e "$FIXTURE_ROOT/fail" ]; then echo '401 PRIVATE_TOKEN' >&2; exit 1; fi
    printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"RIG_OK"}}'
  fi
  ;;
*) exit 1 ;;
esac
`, { mode: 0o700 });
    await writeFile(join(root, 'claude'), `#!/usr/bin/env node
const {readFileSync} = require('node:fs');
(async () => {
  let input = '';
  for await (const part of process.stdin) input += part;
  let result = '对话正常';
  if (input.endsWith('派发')) {
    const {mcpServers} = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--mcp-config') + 1]));
    const {url, token} = JSON.parse(readFileSync(mcpServers.rig.args.at(-1)));
    const response = await fetch(url, {method:'POST', headers:{authorization:'Bearer ' + token}, body:JSON.stringify({id:1,method:'tools/call',params:{name:'dispatch',arguments:{agent:'codex',task:'test'}}})});
    const body = await response.json();
    result = body.error?.message ?? (JSON.parse(body.result.content[0].text).id ? '任务已受理' : '无任务编号');
  }
  console.log(JSON.stringify({type:'result',session_id:'fixture',result}));
})().catch(error => { console.error(error); process.exitCode=1; });
`, { mode: 0o700 });
    const { Runtime } = await import('../dist/runtime/index.js');
    const messages = [];
    const progress = [];
    const ws = { name: 'demo', root };
    runtime = new Runtime({ current: 'demo', main: 'claude', agents: ['codex'], workspaces: { demo: root } },
      async (_chat, text) => { messages.push(text); });
    let buildStarted;
    const started = new Promise(resolve => { buildStarted = resolve; });
    const record = text => { progress.push(text); if (text.includes('Docker #5')) buildStarted(); };
    const startup = runtime.startup(ws, record);
    await Promise.race([started, startup.then(() => assert.fail('build ended before release')), delay(3000, 'timeout', { ref: false }).then(() => assert.fail('no live build progress'))]);
    await assert.rejects(stat(join(root, 'running')), { code: 'ENOENT' });
    await runtime.receive({ id: 'talk', chat: 'cli', text: '你好' });
    await runtime.receive({ id: 'early', chat: 'cli', text: '派发' });
    assert.match(messages[0], /对话正常/);
    assert.match(messages[1], /未受理、未排队、未执行/);
    await writeFile(join(root, 'release'), '');
    await startup;
    assert.match(progress.join('\n'), /Docker #5 执行构建步骤 2\/3 \(RUN\)[\s\S]*Docker #5 完成[\s\S]*正在创建并启动开发容器[\s\S]*正在验证 codex[\s\S]*沙盒就绪/);
    assert.doesNotMatch(progress.join('\n'), /DO_NOT_EXPOSE/);
    assert.equal(messages.length, 2);
    await runtime.receive({ id: 'ready', chat: 'cli', text: '派发' });
    await runtime.idle();
    assert.match(messages[2], /任务已受理/);
    await runtime.close();
    runtime = new Runtime({ current: 'demo', main: 'claude', agents: ['codex', 'claude'], workspaces: { demo: root } },
      async (_chat, text) => { messages.push(text); });
    const partialProgress = [];
    await runtime.startup(ws, text => partialProgress.push(text));
    assert.doesNotMatch(partialProgress.join('\n'), /正在验证 codex/);
    assert.match(partialProgress.join('\n'), /正在验证 claude[\s\S]*可派发 codex, claude/);
    assert.ok(await stat(join(root, 'claude-checked')));
    await runtime.close();
    runtime = new Runtime({ current: 'demo', main: 'claude', agents: ['codex'], workspaces: { demo: root } },
      async (_chat, text) => { messages.push(text); });
    await rm(join(state, 'agents.json'));
    await writeFile(join(root, 'fail'), '');
    await assert.rejects(runtime.startup(ws, record), /codex：模型认证失败/);
    assert.doesNotMatch(progress.join('\n'), /PRIVATE_TOKEN/);
    await runtime.receive({ id: 'failed-talk', chat: 'cli', text: '你好' });
    await runtime.receive({ id: 'failed-dispatch', chat: 'cli', text: '派发' });
    assert.match(messages.at(-2), /对话正常/);
    assert.match(messages.at(-1), /未受理、未排队、未执行/);
  } finally {
    await writeFile(join(root, 'release'), '').catch(() => {});
    await runtime?.close();
    process.env = before;
    await rm(root, { recursive: true, force: true });
  }
});
