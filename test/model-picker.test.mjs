import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {showModelPicker} from '../dist/host/model-picker.js';
import {Runtime} from '../dist/runtime/runtime.js';
import {TuiUi} from '../dist/ui/tui/index.js';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
 let menu, input; const commits=[], errors=[];
 const runtime={modelLane:()=>undefined,currentWorkspace:()=>({name:'a'}),currentLocalSession:()=> 'local',mainProvider:()=> 'claude',mainAgentChoices:()=>['claude','codex'],codexModels:async()=>[{model:'gpt-5',label:'GPT 5'},{model:'gpt-5-mini',label:'GPT 5 Mini'},{model:'o4-mini',label:'O4 Mini'}],configuredModels:()=>[{alias:'work',model:'gpt-5'},{alias:'other',model:'claude-sonnet-4'}],selectMainAgentModel:(...args)=>{commits.push(args);return args[0]!=='claude';}};
 const tui={hasDraft:()=>false,setModel(){},showSessionPicker:(choices,title,cancel,panel)=>{menu={choices,title,cancel,panel};},showGroupedPicker:(groups,title,cancel,panel)=>{menu={groups,title,cancel,panel,choices:groups.flatMap(group=>group.commands)};},showModelInput:(title,submit,cancel)=>{input={title,submit,cancel};}};
 const deps={runtime,tui,bus:{emit(){}},localChat:'chat',wsName:'a',shutdown:new AbortController().signal,loading:()=>false,hasAttachments:()=>false,sanitize:s=>s,print(){},reportInputError:e=>errors.push(e)};
 return {deps,runtime,tui,commits,errors,get menu(){return menu},get input(){return input}};
}
test('picker defers mutation until confirmation; input and menus cancel safely',async()=>{
 const f=fixture();showModelPicker(f.deps);f.menu.choices[0].run();
 assert.match(f.menu.title,/Agent/);f.menu.choices[0].run();await tick();
 f.menu.choices.find(c=>c.label.startsWith('输入')).run();
 f.input.cancel();await tick();assert.equal(f.commits.length,0);
 f.menu.choices.find(c=>c.label.startsWith('输入')).run();f.input.submit('sonnet');
 assert.equal(f.commits.length,0);f.menu.cancel();await tick();assert.equal(f.commits.length,0);
 f.menu.choices[0].run();f.menu.choices[0].run();
 assert.deepEqual(f.commits,[['claude',null,true]]);
});
test('Codex uses native choices and cross-agent confirmation; stale workspace cannot commit',async()=>{
 const f=fixture();showModelPicker(f.deps);f.menu.choices[0].run();f.menu.choices[1].run();await tick();
 f.menu.choices.find(c=>c.label.startsWith('gpt-5  ·'))?.run();
 assert.match(f.menu.panel.hint,/不迁移/);
 f.runtime.currentWorkspace=()=>({name:'b'});f.menu.choices[0].run();assert.equal(f.commits.length,0);
});
test('model list is grouped by configured aliases and neutral model families',async()=>{
 const f=fixture();showModelPicker(f.deps);f.menu.choices[0].run();f.menu.choices[1].run();await tick();
 assert.equal(f.menu.groups[1].label,'Rig 已配置别名');
 assert.ok(f.menu.groups.some(group=>group.label==='gpt-5 系列'));
 assert.ok(f.menu.groups.some(group=>group.label==='o4 系列'));
 assert.equal(f.menu.groups[1].commands[0].label,'work  →  gpt-5  work');
 assert.ok(!f.menu.groups.flatMap(group=>group.commands).some(command=>/推荐|最佳|高质量/u.test(command.label)));
});
test('TUI model input Esc returns without sending, Enter passes query only',()=>{
 const ui=new TuiUi({workspace:'a',localChat:'chat',workspaces:[],agent:'claude',channel:'',onOutput(){}});
 let value, cancelled=0;ui.showModelInput('model',v=>value=v,()=>cancelled++);
 ui.key('sonnet',{name:'s'});ui.key('',{name:'escape'});
 assert.equal(cancelled,1);assert.equal(value,undefined);
 ui.showModelInput('model',v=>value=v,()=>{});ui.key('opus',{name:'o'});ui.key('',{name:'return'});
 assert.equal(value,'opus');assert.equal(ui.hasDraft(),false);
});
test('grouped model picker filters by slash and submits the selected model',()=>{
 const ui=new TuiUi({workspace:'a',localChat:'chat',workspaces:[],agent:'claude',channel:'',onOutput(){}});
 let selected;
 ui.showGroupedPicker([{label:'gpt-5 系列',commands:[{label:'gpt-5',run:()=>selected='gpt-5'},{label:'gpt-5-mini',run:()=>selected='gpt-5-mini'}]},{label:'o4 系列',commands:[{label:'o4-mini',run:()=>selected='o4-mini'}]}],'models');
 ui.insert('mini');
 assert.deepEqual(ui.matches().map(command=>command.label),['gpt-5-mini','o4-mini']);
 ui.key('',{name:'down'});ui.key('',{name:'return'});
 assert.equal(selected,'o4-mini');
});
test('agent switch keeps original session scope and config; same-agent models keep scope',()=>{
 const config={main:'claude',mainVerified:['claude','codex'],current:'a',agents:['claude','codex'],workspaces:{a:'/tmp/a'}};
 const r=new Runtime(config,async()=>{});
 assert.equal(r.currentLocalSession(),'local');r.selectMainAgentModel('claude','sonnet');assert.equal(r.currentLocalSession(),'local');
 r.selectMainAgentModel('codex','native');assert.notEqual(r.currentLocalSession(),'local');assert.equal(r.mainProvider(),'codex');assert.equal(config.main,'claude');
 const scope=r.currentLocalSession();r.selectMainAgentModel('codex',null);assert.equal(r.currentLocalSession(),scope);
 r.restoreMainIdentity({provider:'claude',id:'old',model:'sonnet'});assert.equal(r.mainProvider(),'claude');
});
test('model lanes persist independently and preserve unrelated config across updates',async t=>{
 const {mkdtemp,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const root=await mkdtemp(join(tmpdir(),'rig-model-lanes-'));
 const script=`
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {Runtime} from ${JSON.stringify(new URL('../dist/runtime/runtime.js',import.meta.url).href)};
const home=process.env.RIG_HOME;const path=join(home,'config.json');
const config={main:'claude',agents:['claude','codex'],mainVerified:['claude','codex'],current:'a',workspaces:{a:'/tmp/a'},customSetting:'keep'};
await writeFile(path,JSON.stringify(config));const runtime=new Runtime(config,async()=>{});
await Promise.all([runtime.saveModelLane('main','claude','sonnet'),runtime.saveModelLane('child','codex','gpt-5-mini')]);
let stored=JSON.parse(await readFile(path,'utf8'));
assert.deepEqual(stored.lanes,{main:{provider:'claude',model:'sonnet'},child:{provider:'codex',model:'gpt-5-mini'}});assert.equal(stored.customSetting,'keep');
await runtime.saveModelLane('child',undefined,null);stored=JSON.parse(await readFile(path,'utf8'));assert.equal(stored.lanes.child,null);
await runtime.saveModelLane('child',undefined,undefined);stored=JSON.parse(await readFile(path,'utf8'));assert.equal(Object.hasOwn(stored.lanes,'child'),false);
await runtime.close();
`;
 try {
  const result=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',env:{...process.env,RIG_HOME:root}});
  assert.equal(result.status,0,`${result.stdout}\n${result.stderr}`);
 } finally { await rm(root,{recursive:true,force:true}); }
});
test('cancelling native list loading prevents late picker reopening',async()=>{
 const f=fixture();let resolve;
 f.runtime.codexModels=()=>new Promise(r=>resolve=r);
 showModelPicker(f.deps);f.menu.choices[0].run();f.menu.choices[1].run();
 assert.match(f.menu.title,/正在读取/);f.menu.choices[0].run();
 const cancelled=f.menu;resolve([{model:'late',label:'late'}]);await tick();
 assert.equal(f.menu,cancelled);assert.equal(f.commits.length,0);
});
