import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskTracking } from '../dist/host/task-tracking.js';
import { TuiUi } from '../dist/ui/tui/index.js';
import { Runtime } from '../dist/runtime/runtime.js';

test('task tracking isolates workspaces, preserves metadata and rejects late running events', () => {
 const model = new TaskTracking();
 model.update({workspace:'a',taskId:'1',status:'running',summary:'test',startedAt:1000,lastEventAt:2000});
 model.update({workspace:'a',taskId:'1',status:'running',lastEventAt:3000});
 assert.match(model.line('a',65000),/1m4s.*1m2s前/);
 assert.equal(model.line('b'), '');
 model.update({workspace:'a',taskId:'1',status:'completed',detail:'done'});
 model.update({workspace:'a',taskId:'1',status:'running'});
 assert.equal(model.line('a'), '');
 assert.equal(model.latest('a').summary,'test');
 assert.equal(model.latest('a').detail,'done');
});

test('TUI task activity is visible, scoped and details expose task purpose', () => {
 const ui=new TuiUi({workspace:'a',workspaces:[],localChat:'local',agent:'codex',channel:'',onOutput(){}});
 ui.render({kind:'task.state',workspace:'b',taskId:'other',status:'running',summary:'private'});
 assert.equal(ui.layout().noticeHeight,0);
 ui.render({kind:'task.state',workspace:'a',taskId:'abc',status:'running',summary:'verify build',role:'tester',agent:'codex',startedAt:Date.now(),lastEventAt:Date.now(),activity:'正在执行: npm test'});
 assert.equal(ui.layout().taskHeight,2);
 assert.match(ui.tracking.line('a'),/abc/);
 ui.commands().find(c=>c.label==='查看当前子任务详情').run();
 ui.key('',{name:'return'});
 ui.key('2',{name:'2'});
 const text=ui.taskBrowser.rows(ui.tracking.list('a'),100,100).join('\n');
 assert.match(text,/verify build/); assert.ok(!text.includes('private'));
 ui.render({kind:'task.state',workspace:'a',taskId:'abc',status:'completed',detail:'result'});
 assert.equal(ui.layout().noticeHeight,0);
 assert.equal(ui.layout().taskHeight,0);
});

test('targeted task stop cannot abort a different workspace or replaced task',()=>{
 const controller=new AbortController();
 const fake={publish(){},executions:new Map([['1',{ws:{name:'a'},id:'1',status:'running',controller}]])};
 assert.equal(Runtime.prototype.stopTask.call(fake,'b','1'),false);
 assert.equal(Runtime.prototype.stopTask.call(fake,'a','2'),false);
 assert.equal(controller.signal.aborted,false);
 assert.equal(Runtime.prototype.stopTask.call(fake,'a','1'),true);
 assert.equal(controller.signal.aborted,true);
});

test('task browser supports selection, scrolling and layered Escape without stopping or editing',()=>{
 const ui=new TuiUi({workspace:'a',workspaces:[],localChat:'local',agent:'codex',channel:'',onOutput(){}});
 let stops=0;ui.actions={attachments:()=>0,interrupt(){stops++;}};ui.draft='keep draft';
 for(let i=0;i<2;i++)ui.render({kind:'task.state',workspace:'a',taskId:String(i),status:'running',summary:`task ${i}`,output:'output marker\n'.repeat(40)});
 ui.key('',{name:'up'});assert.equal(ui.taskFocus,'1');ui.key('',{name:'up'});assert.equal(ui.taskFocus,'0');ui.key('',{name:'down'});ui.key('',{name:'return'});
 assert.equal(ui.taskBrowser.taskId,'1');
 ui.key('1',{name:'1'});
 assert.match(ui.taskBrowser.rows(ui.tracking.list('a'),80,100).join('\n'),/output marker/);
 ui.key('',{name:'pagedown'});assert.ok(ui.taskBrowser.offset>0);
 ui.insert('must not edit');assert.equal(ui.draft,'keep draft');
 ui.key('',{name:'escape'});assert.equal(ui.taskBrowser.taskId,undefined);
 ui.key('',{name:'escape'});assert.equal(ui.taskBrowser,undefined);assert.equal(ui.taskFocus,undefined);
 assert.equal(ui.taskFocus,undefined);assert.equal(stops,0);
 ui.key('',{name:'up'});ui.insert(' pasted');assert.equal(ui.taskFocus,undefined);assert.equal(ui.draft,' pastedkeep draft');
 ui.key('',{name:'f3'});assert.equal(ui.taskBrowser,undefined);
});

test('inline tasks preserve multiline editing, stable selection and downward return',()=>{
 const ui=new TuiUi({workspace:'a',workspaces:[],localChat:'local',agent:'codex',channel:'',onOutput(){}});
 for(let i=0;i<5;i++)ui.render({kind:'task.state',workspace:'a',taskId:String(i),status:'running'});
 assert.equal(ui.layout().taskHeight,4);
 ui.restoreDraft('one\ntwo');
 ui.key('',{name:'up'});assert.equal(ui.taskFocus,undefined);
 ui.key('',{name:'up'});assert.equal(ui.taskFocus,'4');
 ui.render({kind:'task.state',workspace:'a',taskId:'5',status:'running'});
 assert.equal(ui.taskFocus,'4');
 ui.key('',{name:'down'});assert.equal(ui.taskFocus,'5');
 ui.key('',{name:'down'});assert.equal(ui.taskFocus,undefined);
 assert.equal(ui.draft,'one\ntwo');
 ui.render({kind:'workspace.changed',workspace:'b'});assert.equal(ui.layout().taskHeight,0);
});

test('task details support wheel, scrollbar paging/dragging and resize clamping',async()=>{
 const {TaskBrowser}=await import('../dist/ui/tui/task-browser.js');
 const browser=new TaskBrowser();browser.taskId='1';
 const tasks=[{workspace:'a',taskId:'1',status:'running',output:'line\n'.repeat(100)}];
 browser.key('1',tasks);
 browser.rows(tasks,75,15);assert.ok(browser.bar(15));
 browser.pointer({button:65,x:10,y:6,release:false},tasks,80,15);assert.equal(browser.offset,3);
 browser.pointer({button:64,x:10,y:6,release:false},tasks,80,15);assert.equal(browser.offset,0);
 browser.pointer({button:0,x:78,y:17,release:false},tasks,80,15);assert.equal(browser.offset,14);
 browser.rows(tasks,75,15);const bar=browser.bar(15);
 browser.pointer({button:0,x:78,y:4+bar.start,release:false},tasks,80,15);
 browser.pointer({button:32,x:78,y:1000,release:false},tasks,80,15);
 assert.equal(browser.offset,browser.total-15);
 browser.pointer({button:0,x:78,y:1000,release:true},tasks,80,15);
 browser.pointer({button:32,x:78,y:4,release:false},tasks,80,15);assert.equal(browser.offset,browser.total-15);
 browser.rows(tasks,75,1000);assert.equal(browser.offset,0);assert.equal(browser.bar(1000),undefined);
});

test('task models distinguish native reports from requests and survive projections', async () => {
 const {taskModelLabel}=await import('../dist/host/task-tracking.js');
 const {TaskBrowser}=await import('../dist/ui/tui/task-browser.js');
 assert.equal(taskModelLabel({agent:'codex'}),'codex 未报告');
 assert.equal(taskModelLabel({agent:'claude',requestedModel:'sonnet'}),'Claude Code sonnet（请求，未报告）');
 const tracking=new TaskTracking();
 tracking.update({workspace:'a',taskId:'abc',status:'running',agent:'claude',requestedModel:'sonnet'});
 tracking.update({workspace:'a',taskId:'abc',status:'running',reportedModel:'claude-sonnet-native'});
 tracking.update({workspace:'a',taskId:'abc',status:'completed'});
 const task=tracking.latest('a');
 assert.equal(taskModelLabel(task),'Claude Code claude-sonnet-native');
 const browser=new TaskBrowser();
 assert.match(browser.rows([task],160,10).join('\n'),/Claude Code claude-sonnet-native/);
 browser.taskId='abc';
 browser.key('4',[task]);
 assert.match(browser.rows([task],160,30).join('\n'),/请求模型：Claude Code sonnet/);
});

test('finished tasks leave the inline list but remain in open details', () => {
 const ui = new TuiUi({workspace:'a',localChat:'local',workspaces:[],agent:'codex',channel:'',onOutput(){}});
 const update = status => ui.render({kind:'task.state',workspace:'a',taskId:'one',status});
 update('running');
 ui.key('',{name:'up'}); ui.key('',{name:'return'});
 assert.equal(ui.taskBrowser.taskId,'one');
 update('completed');
 assert.equal(ui.layout().taskHeight,0);
 assert.equal(ui.taskBrowser.taskId,'one');
 assert.equal(ui.tracking.latest('a').status,'completed');
 ui.key('',{name:'escape'});
 assert.equal(ui.taskFocus,undefined);
});

test('task detail selection copies across soft wraps through the shared clipboard action', async () => {
 const {TaskBrowser}=await import('../dist/ui/tui/task-browser.js');
 const ui=new TuiUi({workspace:'a',workspaces:[],localChat:'local',agent:'codex',channel:'',onOutput(){}});
 ui.taskBrowser=new TaskBrowser();ui.taskBrowser.taskId='one';
 const tasks=[{workspace:'a',taskId:'one',status:'completed',detail:'abcdefghijklmno'}];
 const point=(button,x,y,release=false)=>ui.taskBrowser.pointer({button,x,y,release},tasks,15,12);
 point(0,2,5);point(32,7,6);point(0,7,6,true);
 assert.equal(ui.taskBrowser.selectedText(),'abcdefghijklmno');
 assert.equal(ui.taskBrowser.highlight(2).text,'klmno');
 ui.taskBrowser.rows(tasks,20,12);
 const copies=[];ui.copy=text=>copies.push(text);
 ui.key('',{name:'c',ctrl:true,shift:true});ui.key('',{name:'y',ctrl:true});
 assert.deepEqual(copies,['abcdefghijklmno','abcdefghijklmno']);
 ui.key('',{name:'escape'});assert.equal(ui.taskBrowser.selectedText(),'');
 ui.key('',{name:'escape'});assert.equal(ui.taskBrowser.taskId,undefined);
 ui.key('',{name:'escape'});assert.equal(ui.taskBrowser,undefined);
});

test('detail selection survives activity updates and clears when selected output is replaced', async () => {
 const {TaskBrowser}=await import('../dist/ui/tui/task-browser.js');
 const browser=new TaskBrowser();browser.taskId='one';browser.key('1',[]);
 const task={workspace:'a',taskId:'one',status:'running',activity:'old activity',output:'selected log'};
 const rows=browser.rows([task],75,30);
 const y=rows.indexOf('selected log')+4;
 browser.pointer({button:0,x:2,y,release:false},[task],80,30);
 browser.pointer({button:32,x:14,y,release:false},[task],80,30);
 assert.equal(browser.selectedText(),'selected log');
 browser.rows([{...task,activity:'new activity',recentActivities:['added activity'],output:'selected log\nnew output'}],60,30);
 assert.equal(browser.selectedText(),'selected log');
 browser.rows([{...task,output:'replacement'}],60,30);
 assert.equal(browser.selectedText(),'');
});

test('task inputs enforce ownership, queue multiple messages and allow withdrawal',async()=>{
 const execution={id:'one',ws:{name:'a'},chat:'chat',localSession:'local',status:'running',controller:new AbortController()};
 const runtime={executions:new Map([['one',execution]]),localScope:()=> 'local',publishTaskInputs(){}};
 const queue=(...args)=>Runtime.prototype.queueTaskInput.call(runtime,...args);
 await assert.rejects(()=>queue('b','one','chat','text'),/仅可/);
 await assert.rejects(()=>queue('a','one','other','text'),/仅可/);
 await assert.rejects(()=>queue('a','one','chat','text','other-session'),/仅可/);
 await queue('a','one','chat',' extra ');
 assert.equal(execution.inputs[0].text,'extra');
 await queue('a','one','chat','more');
 assert.equal(execution.inputs.length,2);
 await Runtime.prototype.withdrawTaskInput.call(runtime,'a','one','chat',execution.inputs[0].id);
 assert.equal(execution.inputs[0].state,'withdrawn');
 execution.inputs[1].state='delivering';
 await assert.rejects(()=>Runtime.prototype.withdrawTaskInput.call(runtime,'a','one','chat',execution.inputs[1].id),/已开始/);
 execution.status='finishing';
 await assert.rejects(()=>queue('a','one','chat','more'),/仅可/);
});

test('task controls enforce ownership and preserve resume/fork identity', async () => {
 const parent={id:'parent',ws:{name:'a'},chat:'local',localSession:'session',agent:'claude',status:'running',providerSessionId:'native-parent',controller:new AbortController()};
 const submitted=[];
 const fake={executions:new Map([[parent.id,parent]]),background:new Map(),localScope:()=> 'session',enqueueExecution(task){submitted.push(task);return {id:task.id};}};
 const control=(action,chat='local')=>Runtime.prototype.controlTask.call(fake,action,'a',chat,parent.id);
 await assert.rejects(control('pause','other'),/仅可/);
 await control('pause');
 assert.equal(parent.controller.signal.aborted,true);
 assert.equal(parent.status,'running');
 await assert.rejects(control('resume'),/未暂停/);
 parent.status='paused';
 await control('fork');
 await control('resume');
 assert.notEqual(submitted[0].id,parent.id);
 assert.equal(submitted[0].parentTaskId,parent.id);
 assert.equal(submitted[0].forkSessionId,parent.providerSessionId);
 assert.equal(submitted[0].providerSessionId,undefined);
 assert.equal(submitted[1].id,parent.id);
 assert.equal(submitted[1].providerSessionId,parent.providerSessionId);
 assert.equal(submitted[1].controller.signal.aborted,false);
 assert.equal(parent.status,'paused');
});

test('task detail distinguishes elapsed time from stale or absent execution events', async () => {
 const {TaskBrowser}=await import('../dist/ui/tui/task-browser.js');
 const browser=new TaskBrowser();browser.taskId='preview';
 const now=Date.now();
 const task={taskId:'preview',workspace:'a',status:'running',startedAt:now-65000};
 assert.match(browser.header([task]),/已运行 1m5s.*尚未收到执行事件/);
 assert.match(browser.header([{...task,lastEventAt:now-30000}]),/最近事件 30s前/);
 assert.doesNotMatch(browser.header([{...task,status:'completed',lastEventAt:now-30000}]),/最近事件/);
});

test('main timeline task card bounds activity without mutating detail history', async () => {
 const {taskCardActivity, toolActivityLabel}=await import('../dist/ui/tui/tool-activity.js');
 const activities=[...Array.from({length:10},(_,i)=>`正在执行: tail ${i}`),'命令退出(2): cat missing'];
 const rows=taskCardActivity(activities);
 assert.equal(rows.length,5);
 assert.match(rows[0],/7 条活动见任务详情/);
 assert.match(rows.at(-1),/^✗/);
 assert.equal(activities.length,11);
 assert.match(toolActivityLabel('dispatch','running'),/^▶/);
});

test('task detail actions send to selected task without changing main draft',()=>{
 const ui=new TuiUi({workspace:'a',workspaces:[],localChat:'local',agent:'codex',channel:'',onOutput(){}});
 const sent=[];ui.actions={attachments:()=>0,appendTask:async(...args)=>sent.push(args)};ui.draft='main draft';
 ui.render({kind:'task.state',workspace:'a',taskId:'one',status:'running',summary:'target'});
 ui.openTasks();ui.key('',{name:'return'});ui.key('',{name:'return'});
 const action=ui.menu.commands.find(item=>item.label.startsWith('发消息'));action.run();
 ui.menu.submit('extra');assert.deepEqual(sent,[['a','one','extra']]);assert.equal(ui.draft,'main draft');
});

test('paused task accepts running events when resumed',()=>{
 const tracking=new TaskTracking();
 tracking.update({workspace:'a',taskId:'one',status:'paused'});
 assert.equal(tracking.update({workspace:'a',taskId:'one',status:'running'}).status,'running');
});

test('terminal LF Enter opens task actions and typed menu filtering reaches message composer', async()=>{
 const {terminalInput}=await import('../dist/ui/tui/input.js');
 const ui=new TuiUi({workspace:'a',workspaces:[],localChat:'local',agent:'codex',channel:'',onOutput(){}});
 const sent=[];ui.actions={attachments:()=>0,appendTask:async(...args)=>sent.push(args)};
 ui.render({kind:'task.state',workspace:'a',taskId:'one',status:'running',output:'live preview content'});
 ui.openTasks();
 const input=terminalInput((text,key)=>ui.key(text,key),text=>ui.insert(text));
 input.data('\n');
 assert.equal(ui.taskBrowser.taskId,'one');
 assert.match(ui.taskBrowser.rows(ui.tracking.list('a'),80,40).join('\n'),/live preview content/);
 input.data('\n');assert.equal(ui.menu.title,'子任务操作');
 input.data('发消息');assert.equal(ui.menu.query,'发消息');
 input.data('\n');assert.ok(ui.menu.submit);
 input.data('追加测试内容');input.data('\n');
 assert.deepEqual(sent,[['a','one','追加测试内容']]);
 assert.equal(ui.menu,undefined);assert.equal(ui.taskBrowser.taskId,'one');
 input.close();
});
