import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

test('Codex Docker boundary accepts only readonly Git credential mounts', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rig-boundary-'));
  const root = join(base, 'ws');
  const state = join(base, 'state');
  const bin = join(base, 'bin');
  const before = { ...process.env };
  try {
    const uid = process.getuid?.() ?? 1000;
    const gid = process.getgid?.() ?? 1000;
    const credentials = join(state, 'git-credentials', `ws-${createHash('sha256').update('demo').digest('hex')}`);
    await mkdir(join(root, 'code'), { recursive: true });
    await mkdir(join(state, 'workspaces', 'demo'), { recursive: true });
    await mkdir(credentials, { recursive: true });
    await mkdir(bin);
    await writeFile(join(credentials, 'project.git'), 'fixture');
    await writeFile(join(state, 'workspaces', 'demo', 'sandbox.json'), '{"version":1}');
    await writeFile(join(state, 'config.json'), JSON.stringify({
      agents: ['codex'],
      workspaces: { demo: root },
      reuseHostCodex: false,
      workspaceCodexDockerBoundary: { demo: true },
    }));
    await writeFile(join(bin, 'docker'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'container' && args[1] === 'inspect') {
  console.log(JSON.stringify([{
    Id: '${'a'.repeat(64)}',
    State: { Running: true },
    Config: { User: '${uid}:${gid}' },
    HostConfig: {
      Privileged: false, Runtime: 'runc', GroupAdd: null, Sysctls: {},
      NetworkMode: 'bridge', PidMode: '', IpcMode: 'private', UTSMode: '',
      UsernsMode: 'private', CgroupnsMode: 'private', CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'], CapAdd: null, Devices: [],
      DeviceRequests: null, DeviceCgroupRules: null, VolumesFrom: null
    },
    Mounts: [
      { Type: 'bind', Source: ${JSON.stringify(join(root, 'code'))}, Destination: '/workspace', RW: true, Propagation: 'rprivate' },
      { Type: 'bind', Source: ${JSON.stringify(join(state, 'workspaces', 'demo', 'agent-home'))}, Destination: '/rig-agent', RW: true, Propagation: 'rprivate' },
      { Type: 'bind', Source: ${JSON.stringify(credentials)}, Destination: '/run/rig-git/local', RW: process.env.FIXTURE_GIT_RW === 'true', Propagation: 'rprivate' }
    ]
  }]));
} else if (args[0] === 'info' && args[1] === '--format') {
  console.log(JSON.stringify(['name=seccomp,profile=builtin']));
} else if (args[0] === 'exec') {
  console.log('Seccomp:\\t2\\nNoNewPrivs:\\t1\\nCapEff:\\t0000000000000000\\n1 0 8:1 / /workspace rw - ext4 /dev/sda rw\\n2 0 8:2 / /run/rig-git/local ro - ext4 /dev/sda ro');
} else {
  console.error('unexpected docker invocation: ' + args.join(' '));
  process.exit(1);
}
`, { mode: 0o700 });

    process.env.RIG_HOME = state;
    process.env.PATH = `${bin}${delimiter}${before.PATH}`;
    const { agentLaunch } = await import('../dist/sandbox/index.js');
    const ws = { name: 'demo', root };

    const launch = await agentLaunch(ws, 'codex');
    assert.equal(launch.launcher.at(-1), 'a'.repeat(64));

    process.env.FIXTURE_GIT_RW = 'true';
    await assert.rejects(agentLaunch(ws, 'codex'), /外层隔离检查未通过/);
  } finally {
    process.env = before;
    await rm(base, { recursive: true, force: true });
  }
});
