import test from 'node:test';
import assert from 'node:assert/strict';
import {claimTaskInputs,settleTaskInputs} from '../dist/runtime/task-inputs.js';
import {TaskTracking} from '../dist/host/task-tracking.js';
import {Runtime} from '../dist/runtime/runtime.js';

test('claim includes prestart requirements and settles only messages owned by the turn',()=>{
 const task={inputs:[{id:'one',text:'do this first',state:'queued'}]};
 const active=claimTaskInputs(task);
 task.inputs.push({id:'two',text:'next',state:'queued'});
 settleTaskInputs(task,active.map(i=>i.id),'processed');
 assert.deepEqual(task.inputs.map(i=>i.state),['processed','queued']);
 const next=claimTaskInputs(task);
 settleTaskInputs(task,next.map(i=>i.id),'queued');
 assert.equal(task.inputs[1].state,'queued');
});
test('attempt numbers reject old terminal events after resume',()=>{
 const tracking=new TaskTracking();
 tracking.update({workspace:'a',taskId:'one',attempt:1,status:'paused'});
 tracking.update({workspace:'a',taskId:'one',attempt:2,status:'running'});
 assert.equal(tracking.update({workspace:'a',taskId:'one',attempt:1,status:'cancelled'}).status,'running');
});
test('failed durable message acceptance removes the unaccepted message',async()=>{
 const task={id:'one',ws:{name:'a'},chat:'c',localSession:'s',status:'running',inputs:[]};
 const fake={executions:new Map([['one',task]]),localScope:()=> 's',publishTaskInputs:async()=>{throw Error('disk full');}};
 await assert.rejects(Runtime.prototype.queueTaskInput.call(fake,'a','one','c','text'),/disk full/);
 assert.equal(task.inputs.length,0);
});
test('stop changes execution state before output callbacks can publish it',()=>{
 const task={id:'one',ws:{name:'a'},status:'running',controller:new AbortController()};
 const fake={executions:new Map([['one',task]]),publish(){}};
 Runtime.prototype.stopTask.call(fake,'a','one');
 assert.equal(task.status,'stopping');assert.equal(task.controller.signal.aborted,true);
});
