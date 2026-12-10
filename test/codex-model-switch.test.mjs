import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {CodexAppServerSession} from '../dist/agents/codex-app-server.js';
import {parseLine} from '../dist/input/router.js';
import {Runtime} from '../dist/runtime/runtime.js';

test('native model list follows cursors; resumed thread receives requested model without creating a thread',async()=>{
 const root=await mkdtemp(join(tmpdir(),'rig-model-'));
 await writeFile(join(root,'codex'),`#!/usr/bin/env node
const fs=require('fs');require('readline').createInterface({input:process.stdin}).on('line',line=>{
 const r=JSON.parse(line);fs.appendFileSync(process.env.MODEL_LOG,line+'\\n');
 let result={};
 if(r.method==='model/list') result=r.params.cursor?{data:[{model:'b',displayName:'B',isDefault:true}],nextCursor:null}:{data:[{model:'a',displayName:'A'},{model:'hidden',hidden:true}],nextCursor:'next'};
 if(r.method==='thread/resume')result={thread:{id:r.params.threadId}};
 if(r.method==='turn/start')result={turn:{id:'turn'}};
 console.log(JSON.stringify({id:r.id,result}));
 if(r.method==='turn/start')console.log(JSON.stringify({method:'turn/completed',params:{threadId:r.params.threadId,turn:{id:'turn',status:'completed'}}}));
});`,{mode:0o700});
 const config={cwd:root,options:[],env:{...process.env,PATH:root+':'+process.env.PATH,MODEL_LOG:join(root,'rpc')}};
 const reader=new CodexAppServerSession(config);
 const server=new CodexAppServerSession({...config,model:'b'});
 try {
  assert.deepEqual((await reader.listModels()).map(m=>m.model),['a','b']);reader.close();
  await server.ensureReady('existing-thread',true);
  await server.runTurn({prompt:'hello',signal:AbortSignal.timeout(3000)});
  const calls=(await readFile(join(root,'rpc'),'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(!calls.some(c=>c.method==='thread/start'));
  for(const c of calls.filter(c=>['thread/resume','turn/start'].includes(c.method)))assert.equal(c.params.model,'b');
 }finally{reader.close();server.close();await rm(root,{recursive:true,force:true});}
});
test('model command is local and selection is busy-guarded and workspace-scoped',()=>{
 assert.deepEqual(parseLine('/model'),{kind:'model'});
 assert.deepEqual(parseLine('/model a'),{kind:'model',id:'a'});
 const fake={config:{main:'codex'},turns:new Map(),mainModelChoices:new Map(),localSession:'local',currentWorkspace:()=>({name:'one'}),localScope:Runtime.prototype.localScope,mainProvider:Runtime.prototype.mainProvider,modelScope:Runtime.prototype.modelScope,selectMainModel:Runtime.prototype.selectMainModel};
 Runtime.prototype.selectCodexModel.call(fake,'native-model');
 assert.equal(fake.mainModelChoices.get('["one","local"]'),'native-model');
 fake.turns.set('running',true);assert.throws(()=>Runtime.prototype.selectCodexModel.call(fake,'other'),/等待/);
 fake.turns.clear();Runtime.prototype.selectCodexModel.call(fake,null);assert.equal(fake.mainModelChoices.get('["one","local"]'),null);
});

test('Claude accepts native models and default without config writes; busy guard and validation remain',()=>{
 const fake={config:{main:'claude'},turns:new Map(),mainModelChoices:new Map(),localSession:'local',currentWorkspace:()=>({name:'one'}),localScope:Runtime.prototype.localScope,mainProvider:Runtime.prototype.mainProvider,modelScope:Runtime.prototype.modelScope};
 assert.equal(Runtime.prototype.mainProvider.call(fake),'claude');
 Runtime.prototype.selectMainModel.call(fake,'sonnet');
 assert.equal(fake.mainModelChoices.get('["one","local"]'),'sonnet');
 assert.equal(fake.config.main,'claude');
 assert.throws(()=>Runtime.prototype.selectMainModel.call(fake,'--bad'),/有效/);
 fake.turns.set('busy',true);assert.throws(()=>Runtime.prototype.selectMainModel.call(fake,'opus'),/等待/);
 fake.turns.clear();Runtime.prototype.selectMainModel.call(fake,null);
 assert.equal(fake.mainModelChoices.get('["one","local"]'),null);
});

test('Claude native invocation keeps resume id and sends model independently',async()=>{
 const {runAgent}=await import('../dist/agents/runtime.js');
 const root=await mkdtemp(join(tmpdir(),'rig-claude-model-'));
 const cli=join(root,'claude');
 await writeFile(cli,`#!/usr/bin/env node
require('fs').writeFileSync(process.env.ARGS_LOG,JSON.stringify(process.argv.slice(2)));
process.stdin.resume();process.stdin.on('end',()=>{
 console.log(JSON.stringify({type:'system',subtype:'init',session_id:'existing',model:'reported-model'}));
 console.log(JSON.stringify({type:'result',session_id:'existing',result:'ok'}));
});`,{mode:0o700});
 try {
  let reported;
  await runAgent({provider:'claude',executable:cli,cwd:root,prompt:'hello',sessionId:'existing',options:['--model','sonnet'],env:{...process.env,ARGS_LOG:join(root,'args')},onModel:m=>{reported=m;}});
  const args=JSON.parse(await readFile(join(root,'args'),'utf8'));
  assert.equal(args[args.indexOf('--resume')+1],'existing');
  assert.equal(args[args.indexOf('--model')+1],'sonnet');
  assert.equal(reported,'reported-model');
  await runAgent({provider:'claude',executable:cli,cwd:root,prompt:'hello',sessionId:'existing',options:[],env:{...process.env,ARGS_LOG:join(root,'args')}});
  const defaults=JSON.parse(await readFile(join(root,'args'),'utf8'));
  assert.ok(!defaults.includes('--model'));
  assert.equal(defaults[defaults.indexOf('--resume')+1],'existing');
 }finally {await rm(root,{recursive:true,force:true});}
});
