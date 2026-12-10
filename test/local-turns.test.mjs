import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalTurns } from '../dist/runtime/local-turns.js';
import { InputHistory } from '../dist/input/history.js';

test('cancellation is scoped, idempotent and waits for terminal acknowledgement', async () => {
 const events=[];const turns=new LocalTurns((t,s)=>events.push([t.submissionId,s]));
 const target={workspace:'one',localSession:'local',chat:'chat',submissionId:'a'};
 const a=turns.register(target);turns.state(target,'running');const b=turns.register({...target,submissionId:'b'});
 assert.equal(await turns.cancel({...target,workspace:'other'}),false);
 let finished=false;const wait=turns.cancel(target).then(()=>finished=true);
 assert.equal(a.controller.signal.aborted,true);assert.equal(b.controller.signal.aborted,false);
 await Promise.resolve();assert.equal(finished,false);
 const again=turns.cancel(target);turns.finish(target,'cancelled');await Promise.all([wait,again]);
 turns.finish(target,'completed');
 assert.deepEqual(events.filter(e=>e[0]==='a'),[['a','queued'],['a','running'],['a','cancelling'],['a','cancelled']]);
 assert.equal(await turns.cancel(target),false);
});

test('history keeps original text, snapshots attachments, isolates workspaces and bounds binary data',()=>{
 const h=new InputHistory();const data=Buffer.from('abc');
 h.add({id:'a',workspace:'one',text:'中文\n多行',attachments:[{kind:'image',data}]});data[0]=0;
 h.add({id:'b',workspace:'two',text:'other',attachments:[]});
 assert.equal(h.latest('one').text,'中文\n多行');assert.equal(h.latest('one').attachments[0].data.toString(),'abc');
 for(let i=0;i<35;i++)h.add({id:String(i),workspace:'two',text:'',attachments:[]});
 assert.equal(h.latest('one'),undefined);
});

test('TUI Esc respects menu and selection, Ctrl+C copies, and retrieval restores draft',async()=>{
 const {TuiUi}=await import('../dist/ui/tui/index.js');
 const ui=new TuiUi({workspace:'one',workspaces:[],localChat:'chat',agent:'codex',channel:'',onOutput(){}});
 let stops=0;ui.actions={interrupt:()=>stops++};ui.restoreDraft('草稿');
 ui.menu={query:'',selected:0,commands:[]};ui.key('',{name:'escape'});assert.equal(stops,0);
 ui.key('',{name:'escape'});assert.equal(stops,1);assert.equal(ui.draft,'草稿');
 ui.selection={from:{id:'x',offset:0},to:{id:'x',offset:1}};ui.copySelection=()=>{};
 ui.key('',{ctrl:true,name:'c'});assert.equal(stops,1);
});

test('App Server cancellation waits for acknowledgement and ignores late deltas',async()=>{
 const {CodexAppServerSession}=await import('../dist/agents/codex-app-server.js');
 const server=new CodexAppServerSession({cwd:'/tmp',options:[],env:{}});
 server.threadId='thread';server.proc={kill(){}};
 const requests=[];
 server.request=async(method)=>{requests.push(method);return method==='turn/start'?{turn:{id:'turn'}}:{};};
 const c=new AbortController();let deltas='';
 const result=server.runTurn({prompt:'hello',signal:c.signal,onTextDelta:d=>deltas+=d});
 await new Promise(r=>setImmediate(r));c.abort();
 let settled=false;void result.catch(()=>{settled=true;});await new Promise(r=>setImmediate(r));
 assert.equal(settled,false);assert.ok(requests.includes('turn/interrupt'));
 server.turnListener({method:'item/agentMessage/delta',params:{threadId:'thread',turnId:'turn',delta:'late'}});
 server.turnListener({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'interrupted'}}});
 await assert.rejects(result,/aborted/);assert.equal(deltas,'');server.close();
});

test('App Server interrupts a turn ID received after cancellation',async()=>{
 const {CodexAppServerSession}=await import('../dist/agents/codex-app-server.js');
 const server=new CodexAppServerSession({cwd:'/tmp',options:[],env:{}});server.threadId='thread';server.proc={kill(){}};
 let start;const calls=[];server.request=(m)=>{calls.push(m);return m==='turn/start'?new Promise(r=>start=r):Promise.resolve({});};
 const c=new AbortController();const result=server.runTurn({prompt:'hello',signal:c.signal});c.abort();start({turn:{id:'late'}});
 await new Promise(r=>setImmediate(r));assert.ok(calls.includes('turn/interrupt'));
 server.turnListener({method:'turn/completed',params:{threadId:'thread',turn:{id:'late',status:'interrupted'}}});
 await assert.rejects(result,/aborted/);server.close();
});

test('queued cancellation is immediate and cannot be resurrected by later enqueue',async()=>{
 const turns=new LocalTurns(()=>{}),target={workspace:'w',localSession:'s',chat:'c',submissionId:'q'};
 turns.register(target);assert.equal(await turns.cancel(target),true);
 assert.equal(turns.register(target).controller.signal.aborted,true);
});

test('current cancellation chooses running input rather than newer queued input',async()=>{
 const turns=new LocalTurns(()=>{}),scope={workspace:'w',localSession:'s',chat:'c'};
 const a={...scope,submissionId:'a'},b={...scope,submissionId:'b'};
 const first=turns.register(a);turns.state(a,'running');const queued=turns.register(b);
 const wait=turns.cancelCurrent(scope);assert.equal(first.controller.signal.aborted,true);assert.equal(queued.controller.signal.aborted,false);
 turns.finish(a,'cancelled');await wait;
});

test('unacknowledged provider interruption closes connection and reports uncertainty',{timeout:6000},async()=>{
 const {CodexAppServerSession}=await import('../dist/agents/codex-app-server.js');
 const server=new CodexAppServerSession({cwd:'/tmp',options:[],env:{}});let killed=false;
 server.threadId='thread';server.proc={kill(){killed=true;}};server.request=async m=>m==='turn/start'?{turn:{id:'t'}}:{};
 const c=new AbortController(),result=server.runTurn({prompt:'hi',signal:c.signal});await new Promise(r=>setImmediate(r));c.abort();
 await assert.rejects(result,/停止未确认/);assert.equal(killed,true);assert.equal(server.currentThreadId,undefined);
});

test('fallback abort waits for process termination and preserves observed session ID',{timeout:6000},async()=>{
 const {mkdtemp,writeFile,rm}=await import('node:fs/promises');const {join}=await import('node:path');const {tmpdir}=await import('node:os');
 const {runAgent}=await import('../dist/agents/runtime.js');const root=await mkdtemp(join(tmpdir(),'rig-abort-'));
 try {
  const file=join(root,'agent');await writeFile(file,`#!/usr/bin/env node
console.log(JSON.stringify({type:'thread.started',thread_id:'preserved'}));
setInterval(()=>{},1000);
`,{mode:0o700});
  const c=new AbortController();let id;
  await assert.rejects(runAgent({provider:'codex',executable:file,cwd:root,prompt:'hi',signal:c.signal,onSessionId:value=>{id=value;c.abort();}}),/aborted/);
  assert.equal(id,'preserved');
 } finally {await rm(root,{recursive:true,force:true});}
});

test('Runtime local cancellation leaves channel turns and background execution alone',async()=>{
 const {Runtime}=await import('../dist/runtime/index.js');
 const r=new Runtime({current:'w',main:'codex',agents:[],workspaces:{w:'/tmp'}},async()=>{});
 const background=new AbortController();r.execution={controller:background,status:'running'};
 let started;const ready=new Promise(resolve=>started=resolve);const calls=[];
 r.turn=async(...args)=>{calls.push(args[1]);const signal=args[10];if(signal){started();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));}};
 const local=r.enqueue({name:'w',root:'/tmp'},'local','hi',undefined,false,[],undefined,undefined,'one');
 await ready;
 const channel=r.enqueue({name:'w',root:'/tmp'},'remote','hi',undefined,false,[],undefined,'wecom','two');
 await r.cancelLocalTurn({workspace:'w',localSession:'local',chat:'local',submissionId:'one'});
 await Promise.all([local,channel]);assert.deepEqual(calls,['local','remote']);assert.equal(background.signal.aborted,false);
 r.execution=undefined;await r.close();
});
