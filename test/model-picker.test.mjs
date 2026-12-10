import test from 'node:test';
import assert from 'node:assert/strict';
import {showModelPicker} from '../dist/host/model-picker.js';
import {Runtime} from '../dist/runtime/runtime.js';
import {TuiUi} from '../dist/ui/tui/index.js';

const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
 let menu, input; const commits=[], errors=[];
 const runtime={currentWorkspace:()=>({name:'a'}),currentLocalSession:()=> 'local',mainProvider:()=> 'claude',mainAgentChoices:()=>['claude','codex'],codexModels:async()=>[{model:'native',label:'Native'}],selectMainAgentModel:(...args)=>{commits.push(args);return args[0]!=='claude';}};
 const tui={hasDraft:()=>false,setModel(){},showSessionPicker:(choices,title,cancel,panel)=>{menu={choices,title,cancel,panel};},showModelInput:(title,submit,cancel)=>{input={title,submit,cancel};}};
 const deps={runtime,tui,bus:{emit(){}},localChat:'chat',wsName:'a',shutdown:new AbortController().signal,loading:()=>false,hasAttachments:()=>false,sanitize:s=>s,print(){},reportInputError:e=>errors.push(e)};
 return {deps,runtime,tui,commits,errors,get menu(){return menu},get input(){return input}};
}
test('picker defers mutation until confirmation; input and menus cancel safely',async()=>{
 const f=fixture();showModelPicker(f.deps);
 assert.match(f.menu.title,/Agent/);f.menu.choices[0].run();await tick();
 f.menu.choices.find(c=>c.label.startsWith('输入')).run();
 f.input.cancel();await tick();assert.equal(f.commits.length,0);
 f.menu.choices.find(c=>c.label.startsWith('输入')).run();f.input.submit('sonnet');
 assert.equal(f.commits.length,0);f.menu.cancel();await tick();assert.equal(f.commits.length,0);
 f.menu.choices[0].run();f.menu.choices[0].run();
 assert.deepEqual(f.commits,[['claude',null,true]]);
});
test('Codex uses native choices and cross-agent confirmation; stale workspace cannot commit',async()=>{
 const f=fixture();showModelPicker(f.deps);f.menu.choices[1].run();await tick();
 f.menu.choices[1].run();assert.match(f.menu.panel.hint,/不迁移/);
 f.runtime.currentWorkspace=()=>({name:'b'});f.menu.choices[0].run();assert.equal(f.commits.length,0);
});
test('TUI model input Esc returns without sending, Enter passes query only',()=>{
 const ui=new TuiUi({workspace:'a',localChat:'chat',workspaces:[],agent:'claude',channel:'',onOutput(){}});
 let value, cancelled=0;ui.showModelInput('model',v=>value=v,()=>cancelled++);
 ui.key('sonnet',{name:'s'});ui.key('',{name:'escape'});
 assert.equal(cancelled,1);assert.equal(value,undefined);
 ui.showModelInput('model',v=>value=v,()=>{});ui.key('opus',{name:'o'});ui.key('',{name:'return'});
 assert.equal(value,'opus');assert.equal(ui.hasDraft(),false);
});
test('agent switch keeps original session scope and config; same-agent models keep scope',()=>{
 const config={main:'claude',mainVerified:['claude','codex'],current:'a',agents:['claude','codex'],workspaces:{a:'/tmp/a'}};
 const r=new Runtime(config,async()=>{});
 assert.equal(r.currentLocalSession(),'local');r.selectMainAgentModel('claude','sonnet');assert.equal(r.currentLocalSession(),'local');
 r.selectMainAgentModel('codex','native');assert.notEqual(r.currentLocalSession(),'local');assert.equal(r.mainProvider(),'codex');assert.equal(config.main,'claude');
 const scope=r.currentLocalSession();r.selectMainAgentModel('codex',null);assert.equal(r.currentLocalSession(),scope);
 r.restoreMainIdentity({provider:'claude',id:'old',model:'sonnet'});assert.equal(r.mainProvider(),'claude');
});
test('cancelling native list loading prevents late picker reopening',async()=>{
 const f=fixture();let resolve;
 f.runtime.codexModels=()=>new Promise(r=>resolve=r);
 showModelPicker(f.deps);f.menu.choices[1].run();
 assert.match(f.menu.title,/正在读取/);f.menu.choices[0].run();
 const cancelled=f.menu;resolve([{model:'late',label:'late'}]);await tick();
 assert.equal(f.menu,cancelled);assert.equal(f.commits.length,0);
});
