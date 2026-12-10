import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgent } from '../dist/agents/runtime.js';

for (const provider of ['codex', 'claude']) {
  test(`${provider} fork binds only the new native session`, async () => {
    const bindings = [];
    const script = `
      const args = process.argv.slice(2);
      if (${JSON.stringify(provider)} === 'codex' ? args[1] !== 'fork' : !args.includes('--fork-session')) process.exit(2);
      process.stdin.resume();
      process.stdin.on('end', () => {
        for (const id of ['parent', 'child']) console.log(JSON.stringify(${JSON.stringify(provider)} === 'codex' ? {type:'thread.started',thread_id:id} : {type:'result',session_id:id}));
      });`;
    const id = await runAgent({ provider, launcher: [process.execPath, '-e', script, '--'],
      sessionId: 'parent', forkSession: true, prompt: 'continue', onSessionId: id => bindings.push(id) });
    assert.equal(id, 'child');
    assert.deepEqual(bindings, ['child']);
  });
}
