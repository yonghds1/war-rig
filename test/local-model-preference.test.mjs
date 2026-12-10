import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const root=await mkdtemp(join(tmpdir(),'rig-model-pref-'));
process.env.RIG_HOME=root;
const {Runtime}=await import('../dist/runtime/runtime.js');
const {readLocalModelPreference}=await import('../dist/core/local-model-preference.js');
const config={main:'claude',mainVerified:['claude','codex'],current:'a',agents:['claude','codex'],workspaces:{a:root,b:root}};
const dir=join(root,'workspaces','a');

test('confirmed model choice survives a fresh runtime without a model turn; reset clears it',async()=>{
 try {
  const first=new Runtime(config,async()=>{});
  await mkdir(join(dir,'local-model-preference.json'),{recursive:true});
  assert.throws(()=>first.selectMainAgentModel('codex','native',true));
  assert.equal(first.mainProvider(),'claude');
  await rm(join(dir,'local-model-preference.json'),{recursive:true});
  first.selectMainAgentModel('codex','native',true);
  const uid=first.currentLocalSession();
  assert.notEqual(uid,'local');
  assert.deepEqual(await readLocalModelPreference(dir),{provider:'codex',model:'native',uid});
  const second=new Runtime(config,async()=>{});
  second.restoreMainPreference(await readLocalModelPreference(dir));
  assert.equal(second.mainProvider(),'codex');
  assert.equal(second.currentLocalSession(),uid);
  second.selectMainAgentModel('codex',null,true);
  assert.deepEqual(await readLocalModelPreference(dir),{provider:'codex',model:null,uid});
  assert.equal(await readLocalModelPreference(join(root,'workspaces','b')),undefined);
  second.resetMainPreference();
  assert.equal(await readLocalModelPreference(dir),undefined);
  assert.equal(second.mainProvider(),'claude');
  assert.equal(config.main,'claude');
 } finally {await rm(root,{recursive:true,force:true});}
});
