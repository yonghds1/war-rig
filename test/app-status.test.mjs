import test from 'node:test';
import assert from 'node:assert/strict';
import {parseAppObservation,appSnapshotFields} from '../dist/sandbox/app-status.js';
import {AppObserver} from '../dist/host/app-observer.js';
test('preview protocol validates modes, state and health without inferring defaults',()=>{
 const o=parseAppObservation('{"version":1,"mode":"preview","state":"running","healthy":true}');
 assert.equal(appSnapshotFields({checkedAt:'now',availability:'observed',observation:o})[0][1],'preview 预览');
 for(const value of [{version:1,mode:'prod',state:'running',healthy:true},{version:1,mode:'dev',state:'ready',healthy:true},{version:1,mode:'dev',state:'running'}])assert.throws(()=>parseAppObservation(JSON.stringify(value)));
 assert.deepEqual(appSnapshotFields({checkedAt:'now',availability:'unsupported'}),[['预览模式','未确认（尚无模式记录）']]);
 assert.deepEqual(appSnapshotFields({checkedAt:'now',availability:'unsupported',observation:o}),[['预览模式','未确认（尚无模式记录）']]);
 assert.match(appSnapshotFields({checkedAt:'now',availability:'error',observation:o})[0][1],/上次/);
});
test('observer coalesces queries, scopes results and retains previous observation on errors',async()=>{
 let resolve;let calls=0;const emitted=[];
 const observer=new AppObserver((w,s)=>emitted.push([w,s]),async()=>{calls++;return await new Promise(r=>resolve=r);});
 const ws={name:'a',root:'/tmp'};const a=observer.refresh(ws),b=observer.refresh(ws);assert.equal(calls,1);
 const observation={version:1,mode:'dev',state:'running',healthy:true};resolve({checkedAt:'1',availability:'observed',observation});await Promise.all([a,b]);
 const next=observer.refresh(ws);resolve({checkedAt:'2',availability:'error'});await next;
 assert.equal(emitted[1][1].observation.mode,'dev');assert.equal(emitted[1][1].availability,'error');
 const hidden=observer.refresh({name:'b',root:'/tmp'});observer.close();resolve({checkedAt:'3',availability:'unregistered'});await hidden;assert.equal(emitted.length,2);
});
test('sidebar uses workspace-keyed preview observations',async()=>{
 const {TuiUi}=await import('../dist/ui/tui/index.js');
 const ui=new TuiUi({workspace:'a',workspaces:[],localChat:'local',agent:'codex',channel:'',onOutput(){}});
 ui.render({kind:'app.snapshot',workspace:'b',snapshot:{checkedAt:'now',availability:'observed',observation:{version:1,mode:'preview',state:'running',healthy:true}}});
 assert.ok(!ui.sidebarFields().join(' ').includes('preview 预览'));
 ui.render({kind:'workspace.changed',workspace:'b'});assert.ok(ui.sidebarFields().join(' ').includes('preview 预览'));
});

test('sidebar explains missing mode records without requiring status commands',async()=>{
 const {TuiUi}=await import('../dist/ui/tui/index.js');
 const ui=new TuiUi({workspace:'a',workspaces:[],localChat:'local',agent:'codex',channel:'',onOutput(){}});
 ui.render({kind:'app.snapshot',workspace:'a',snapshot:{checkedAt:'now',availability:'unsupported'}});
 const fields=ui.sidebarFields().join('\n');
 assert.match(fields,/预览模式.*尚无模式记录/);
 assert.ok(!fields.includes('状态查询'));
 assert.ok(!fields.includes('未接入状态查询'));
});

test('project mode record is read-only, bounded and confined; health is independent',async()=>{
 const {mkdtemp,mkdir,writeFile,readFile,symlink,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const {readPreviewModeRecord,parsePreviewModeRecord}=await import('../dist/sandbox/app-status.js');
 const root=await mkdtemp(join(tmpdir(),'rig-mode-'));
 try {
  assert.equal(await readPreviewModeRecord(root),undefined);
  await mkdir(join(root,'.rig'));
  const record={version:1,mode:'preview',updatedAt:'2026-12-09T12:00:00Z'};
  const path=join(root,'.rig/preview-mode.json');
  await writeFile(path,JSON.stringify(record));
  assert.deepEqual(await readPreviewModeRecord(root),record);
  assert.equal(await readFile(path,'utf8'),JSON.stringify(record));
  assert.deepEqual(appSnapshotFields({checkedAt:'now',availability:'unsupported',modeRecord:record}),[['预览模式','preview 预览（最后成功）'],['健康检查','未检查']]);
  const fields=appSnapshotFields({checkedAt:'now',availability:'observed',modeRecord:record,observation:{version:1,mode:'preview',state:'stopped',healthy:false}});
  assert.equal(fields[0][1],'preview 预览（最后成功）');assert.deepEqual(fields[1],['健康检查','未通过']);
  for(const bad of [{...record,mode:'prod'},{...record,updatedAt:'bad'},{}])assert.throws(()=>parsePreviewModeRecord(JSON.stringify(bad)));
  await writeFile(path,'x'.repeat(4097));await assert.rejects(readPreviewModeRecord(root),/4KiB/);
  await rm(path);await symlink('/etc/passwd',path);await assert.rejects(readPreviewModeRecord(root),/超出/);
 } finally {await rm(root,{recursive:true,force:true});}
});
