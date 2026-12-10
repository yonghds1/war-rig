import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { parseShellArgs, terminalArgs } from '../dist/sandbox/terminal.js';
import { SandboxTerminalView } from '../dist/ui/tui/sandbox-terminal.js';

test('shell arguments are explicit argv and reject ambiguous options', () => {
  assert.deepEqual(parseShellArgs(['demo', '--start', '--shell', '/bin/sh']), { name: 'demo', options: { start: true, shell: '/bin/sh' } });
  assert.throws(() => parseShellArgs(['--shell', '--root']));
  assert.throws(() => parseShellArgs(['demo', 'other']));
  assert.ok(terminalArgs('a'.repeat(64), '/bin/bash').includes('/bin/bash'));
  assert.throws(() => terminalArgs('id', '-root'));
});

test('terminal model responds to queries, preserves alternate screen and paste modes', async () => {
  const view = new SandboxTerminalView({ name: 'demo', root: '/tmp' }, () => {});
  const sent = [];
  view.connection = { write: data => sent.push(data), resize() {}, close: async () => {} };
  const write = data => new Promise(resolve => view.terminal.write(data, resolve));
  await write('normal\x1b[?1049hfull-screen');
  assert.equal(view.terminal.buffer.active.type, 'alternate');
  await write('\x1b[?1049l\x1b[?2004h\x1b[?1h\x1b[6n');
  assert.equal(view.terminal.buffer.active.type, 'normal');
  assert.ok(sent.some(s => /\x1b\[\d+;\d+R/.test(s)));
  view.input('\x1b[A');
  assert.equal(sent.at(-1), '\x1bOA');
  view.paste('hello\nworld');
  assert.equal(sent.at(-1), '\x1b[200~hello\nworld\x1b[201~');
  await view.close();
});

test('target resolver pins ID and rejects writable credential/foreign mounts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rig-shell-target-'));
  try {
    const code = `
      import assert from 'node:assert/strict';
      import { mkdir, writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      import { terminalTarget } from './dist/sandbox/terminal.js';
      const root=process.env.RIG_HOME, ws={name:'demo',root};
      await mkdir(join(root,'code'),{recursive:true});
      await mkdir(join(root,'workspaces','demo'),{recursive:true});
      await writeFile(join(root,'workspaces','demo','sandbox.json'),'{}');
      assert.equal(await terminalTarget(ws),'a'.repeat(64));
      process.env.BAD_MOUNT='1';
      await assert.rejects(terminalTarget(ws),/挂载/);
    `;
    await mkdir(join(root, 'bin'));
    await writeFile(join(root, 'bin', 'docker'), `#!/usr/bin/env node
const root=process.env.RIG_HOME;
console.log(JSON.stringify([{Id:'a'.repeat(64),State:{Running:true},Config:{User:'1000:1000'},HostConfig:{Privileged:false},Mounts:[
{Type:'bind',Source:root+'/code',Destination:'/workspace',RW:true,Propagation:'rprivate'},
{Type:'bind',Source:root+'/workspaces/demo/agent-home',Destination:'/rig-agent',RW:true,Propagation:'rprivate'},
...(process.env.BAD_MOUNT?[{Type:'bind',Source:'/tmp',Destination:'/extra',RW:true}]:[])
]}]));
`, { mode: 0o700 });
    execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, RIG_HOME: root, PATH: `${root}/bin:${process.env.PATH}` } });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('embedded transport supplies a real TTY and forwards input', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'rig-shell-pty-'));
  try {
    await mkdir(join(root, 'bin'));
    await writeFile(join(root, 'bin', 'docker'), `#!/usr/bin/env node
const a=process.argv.slice(2),root=process.env.RIG_HOME;
if(a[0]==='container')console.log(JSON.stringify([{Id:'a'.repeat(64),State:{Running:true},Config:{User:'1000:1000'},HostConfig:{Privileged:false},Mounts:[{Type:'bind',Source:root+'/code',Destination:'/workspace',RW:true,Propagation:'rprivate'},{Type:'bind',Source:root+'/workspaces/demo/agent-home',Destination:'/rig-agent',RW:true,Propagation:'rprivate'}]}]));
else if(a.includes('-it')){const r=require('child_process').spawnSync('/bin/sh',['-c','test -t 0 || exit 9; stty size; echo PTY_READY; read value; echo GOT:$value'],{stdio:'inherit'});process.exit(r.status||0);}
`, { mode: 0o700 });
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import {mkdir,writeFile} from 'node:fs/promises';
      import {openTerminal} from './dist/sandbox/terminal.js';
      const root=process.env.RIG_HOME;
      await mkdir(root+'/code',{recursive:true});await mkdir(root+'/workspaces/demo',{recursive:true});
      await writeFile(root+'/workspaces/demo/sandbox.json','{}');
      let text='',sent=false; let resolve;const done=new Promise(r=>resolve=r);
      const connection=await openTerminal({name:'demo',root},{cols:91,rows:27},data=>{text+=data;if(text.includes('PTY_READY')&&!sent){sent=true;connection.write('hello\\r');}},code=>resolve(code));
      const timer=setTimeout(()=>resolve(99),5000);
      try {assert.equal(await done,0,text);assert.match(text,/27 91/);assert.match(text,/GOT:hello/);}finally{clearTimeout(timer);await connection.close();}
    `], { timeout: 10000, env: { ...process.env, RIG_HOME: root, PATH: `${root}/bin:${process.env.PATH}` } });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('terminal focus forwards control keys and preserves chat draft on return', async () => {
  const { TuiUi } = await import('../dist/ui/tui/index.js');
  const ui = new TuiUi({workspace:'demo',workspaces:['demo'],localChat:'local',agent:'codex',channel:'',onOutput(){}});
  const sent=[];
  ui.draft='保留草稿';ui.terminalPage=true;
  ui.terminals.set('demo',{input:s=>sent.push(s),paste:s=>sent.push('PASTE:'+s),running:true});
  ui.key('\x03',{ctrl:true,name:'c',sequence:'\x03'});
  ui.key('\x11',{ctrl:true,name:'q',sequence:'\x11'});
  ui.insert('粘贴\x1d');
  assert.equal(ui.terminalPage,true);
  ui.key('\x1d',{sequence:'\x1d'});
  assert.equal(ui.terminalPage,false);
  assert.equal(ui.draft,'保留草稿');
  assert.deepEqual(sent,['\x03','\x11','PASTE:粘贴\x1d']);
});
