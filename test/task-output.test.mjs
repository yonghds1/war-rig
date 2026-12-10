import test from 'node:test';
import assert from 'node:assert/strict';
import { taskOutput, appendTaskOutput } from '../dist/agents/task-output.js';

test('records all Claude tools and labels failed results', () => {
  const entries = taskOutput({type:'assistant',message:{content:[{type:'tool_use',name:'Bash',id:'a',input:{command:'npm run build'}},{type:'tool_use',name:'Read',id:'b',input:{file_path:'src/index.ts'}}]}});
  assert.equal(entries.length, 2);
  assert.match(entries[0], /npm run build/);
  assert.match(entries[1], /src\/index.ts/);
  assert.match(taskOutput({type:'user',message:{content:[{type:'tool_result',tool_use_id:'a',is_error:true,content:'compile error'}]}})[0], /✗.*\[a\]\ncompile error/);
});

test('records Codex command, exit status and bounded output', () => {
  const entries = taskOutput({type:'item.completed',item:{type:'command_execution',command:'npm test',exit_code:1,aggregated_output:'x'.repeat(7000)}});
  const output = appendTaskOutput('old\n'.repeat(7000), entries);
  assert.match(output, /更早记录已移出/);
  assert.match(output, /命令结束 \(1\)\n\$ npm test/);
  assert.match(output, /已省略/);
  assert.ok(output.length <= 24000);
});

test('stage report is sourced from command output, not Agent prose', async () => {
  const { taskStageReport } = await import('../dist/agents/task-output.js');
  const output = '[build] web: started\n[build] web: completed (259.735s)';
  assert.equal(taskStageReport({type:'item.completed',item:{type:'command_execution',aggregated_output:output}}), 'web：完成（259.735 秒）');
  assert.equal(taskStageReport({type:'assistant',message:{content:[{type:'text',text:output}]}}), undefined);
  assert.equal(taskStageReport({type:'user',message:{content:[{type:'tool_result',content:'[build] sync: failed (2s)'}]}}), 'sync：失败（2 秒）');
});
