import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { localSessions, importLegacySession, sessionLabel, validSession } from '../dist/core/sessions.js';
import { parseLine, interpret } from '../dist/input/router.js';

test('resume parsing reserves only the exact command and keeps staged attachments',async()=>{
 assert.deepEqual(parseLine('/resume'),{kind:'resume'});
 assert.deepEqual(parseLine('/resume local'),{kind:'resume',id:'local'});
 assert.match(parseLine('/resume one two').error,/用法/);
 assert.equal(parseLine('/resume-other'),undefined);
 const staged=[{kind:'image',data:Buffer.from('a')}];
 await interpret('/resume local',staged);assert.equal(staged.length,1);
});

test('legacy import is explicit, preserves source, validates binding, and deduplicates',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'rig-legacy-'));
 try {
  const binding={id:'old-thread',provider:'claude'};
  await writeFile(join(dir,'session.json'),JSON.stringify(binding));
  await writeFile(join(dir,'session-local.json'),'{bad');
  await writeFile(join(dir,'session-12345678-1234-1234-1234-123456789abc.json'),JSON.stringify({id:4,provider:'bogus'}));
  const list=await localSessions(dir);assert.equal(list.length,1);assert.equal(list[0].legacy,true);
  assert.match(sessionLabel(list[0]),/旧版共享绑定/);assert.match(sessionLabel(list[0]),/不回显历史/);
  const imported=await importLegacySession(dir,list[0]);assert.equal(validSession(imported.uid),true);
  assert.notEqual(imported.uid,'local');assert.deepEqual(JSON.parse(await readFile(join(dir,'session.json'),'utf8')),binding);
  assert.equal((await localSessions(dir)).length,1);
  assert.equal((await importLegacySession(dir,list[0])).uid,imported.uid);
  assert.equal((await readdir(dir)).filter(f=>f.startsWith('session-')).length,3);
 } finally {await rm(dir,{recursive:true,force:true});}
});

test('resume controller gives current feedback, shares Console selection and guards switching',async()=>{
 const root=await mkdtemp(join(tmpdir(),'rig-resume-control-'));
 try {
  execFileSync(process.execPath,['--input-type=module','-e',`
   import assert from 'node:assert/strict';
   import {mkdir,writeFile} from 'node:fs/promises';
   import {createSessionResume} from './dist/host/session-resume.js';
   const root=process.env.RIG_HOME;await mkdir(root+'/workspaces/demo',{recursive:true});
   const dir=root+'/workspaces/demo/';const uid='12345678-1234-1234-1234-123456789abc';
   await writeFile(dir+'session-local.json',JSON.stringify({id:'current',provider:'claude'}));
   await writeFile(dir+'session-'+uid+'.json',JSON.stringify({id:'target',provider:'codex'}));
   let busy=false,draft=false,loading=false,switched;const text=[];
   const resume=createSessionResume({currentWorkspace:()=>({name:'demo',root}),currentSession:{workspace:'demo',uid:'local'},loading:()=>loading,busy:()=>busy,hasDraft:()=>draft,aborted:()=>false,print:s=>text.push(s),switchTo:(s,w)=>switched={s,w}});
   await resume();assert.ok(text.at(-1).includes('/resume <会话编号>'));
   await resume('local');assert.match(text.at(-1),/当前已是此会话/);assert.equal(switched,undefined);
   busy=true;await resume(uid);assert.match(text.at(-1),/等待/);busy=false;
   draft=true;await resume(uid);assert.match(text.at(-1),/草稿/);draft=false;
   loading=true;await resume();assert.match(text.at(-1),/正在加载/);loading=false;
   await resume('missing');assert.match(text.at(-1),/没有匹配/);
   await resume(uid);assert.equal(switched.s.uid,uid);assert.equal(switched.w,'demo');
   let choices; switched=undefined;
   const pick=createSessionResume({currentWorkspace:()=>({name:'demo',root}),currentSession:{workspace:'demo',uid},loading:()=>false,busy:()=>false,hasDraft:()=>false,aborted:()=>false,print:s=>text.push(s),preview:async()=>{throw Error('unexpected preview');},picker:items=>{choices=items;},switchTo:(s,w)=>switched={s,w}});
   await pick(); choices.find(item=>item.label.includes('当前')).run();
   for(let i=0;i<50&&!switched;i++) await new Promise(resolve=>setTimeout(resolve,10));
   assert.equal(switched?.s.uid,uid);
  `],{env:{...process.env,RIG_HOME:root}});
 } finally {await rm(root,{recursive:true,force:true});}
});

test('shared input handler routes resume locally, never submits it to an Agent',async()=>{
 const {createInputHandler}=await import('../dist/host/commands.js');
 const {TurnTracker}=await import('../dist/host/lifecycle.js');
 const tracker=new TurnTracker(),resumes=[],output=[];let submitted=0;
 const handler=createInputHandler({runtime:{},previewPort:()=>8080,localChat:'local',staged:[],tracker,print:s=>output.push(s),submit:()=>submitted++,resume:async id=>{resumes.push(id);},aborted:()=>false,signal:new AbortController().signal,afterPrompt(){}});
 handler('/resume');handler('/resume local');handler('/resume a b');await tracker.drain();
 assert.deepEqual(resumes,[undefined,'local']);assert.equal(submitted,0);assert.ok(output.some(s=>s.includes('用法')));
});
