import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {taskDeadline,taskEndReason,taskTimeoutMinutes,taskTimeoutLabel} from '../dist/runtime/task-deadline.js';
import {anySignal} from '../dist/core/signal.js';

test('task budgets validate explicitly and distinguish timeout from user cancellation',async()=>{
 assert.equal(taskTimeoutMinutes(),0);assert.equal(taskTimeoutMinutes(0),0);assert.match(taskTimeoutLabel(0),/不限制/);assert.equal(taskTimeoutMinutes(120),120);
 for(const v of [-1,1.5,1441,NaN,'60'])assert.throws(()=>taskTimeoutMinutes(v));
 let warnings=0;const deadline=taskDeadline(30,()=>warnings++);
 try {await wait(70);assert.equal(warnings,1);assert.equal(taskEndReason(deadline.signal),'timed_out');}finally{deadline.close();}
 const user=new AbortController();const later=taskDeadline(100,()=>{});
 const signal=anySignal([user.signal,later.signal]);user.abort();
 await wait(120);assert.equal(taskEndReason(signal),'cancelled');later.close();
 assert.equal(taskEndReason(new AbortController().signal),'failed');
});
test('closing a deadline cancels warning and timeout',async()=>{
 let warnings=0;const d=taskDeadline(20,()=>warnings++);d.close();await wait(60);
 assert.equal(warnings,0);assert.equal(d.signal.aborted,false);
});
