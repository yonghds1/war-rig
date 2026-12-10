import fcntl, json, os, pathlib, pty, select, struct, subprocess, tempfile, termios, time

with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    state = root / 'workspaces/demo'
    state.mkdir(parents=True)
    (root / 'config.json').write_text(json.dumps(dict(main='codex', agents=[], current='demo', workspaces=dict(demo=tmp))))
    for uid, title, thread in [('local', 'Original session', 'original'), ('12345678-1234-1234-1234-123456789abc', 'Target session', 'target-thread')]:
        (state / f'session-{uid}.json').write_text(json.dumps(dict(id=thread, title=title, provider='codex')))
    fake = root / 'codex'
    fake.write_text('''#!/usr/bin/env python3
import json, os, sys
for line in sys.stdin:
    msg = json.loads(line)
    method, params = msg['method'], msg.get('params', {})
    with open(os.environ['RPC_LOG'], 'a') as log:
        log.write(json.dumps(msg) + '\\n')
    thread = params.get('threadId')
    result = {'initialize': {}, 'thread/turns/list': {'data': [{'items': [{'type': 'userMessage', 'content': [{'type': 'text', 'text': 'Restored user marker'}]}, {'type': 'agentMessage', 'text': 'Restored history marker'}]}]}, 'thread/resume': {'thread': {'id': thread}}, 'turn/start': {'turn': {'id': 'test-turn'}}}[method]
    print(json.dumps(dict(id=msg['id'], result=result)), flush=True)
    if method == 'turn/start':
        for name, fields in [('item/completed', {'item': {'type': 'agentMessage', 'text': 'Continued reply marker'}}), ('turn/completed', {'turn': {'id': 'test-turn', 'status': 'completed'}})]:
            print(json.dumps(dict(method=name, params=dict(threadId=thread, turnId='test-turn', **fields))), flush=True)
''')
    fake.chmod(0o700)
    (root / 'docker').write_text('#!/bin/sh\nexit 1\n')
    (root / 'docker').chmod(0o700)
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 25, 110, 0, 0))
    rpc = root / 'rpc.log'
    env = dict(os.environ, TERM='xterm-256color', RIG_HOME=tmp, RPC_LOG=str(rpc), PATH=tmp + os.pathsep + os.environ['PATH'], RIG_DISABLE_APP_SERVER='0')
    proc = subprocess.Popen(['node', 'dist/cli.js', 'start', '--tui'], stdin=slave, stdout=slave, stderr=slave, env=env)

    def until(text):
        data = b''
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            if select.select([master], [], [], .05)[0]:
                data += os.read(master, 65536)
                if text.encode() in data:
                    return data
        raise AssertionError((text, data[-3000:]))

    def keys(data):
        os.write(master, data)

    def calls():
        return [json.loads(line) for line in rpc.read_text().splitlines()] if rpc.exists() else []

    try:
        until('WAR RIG')
        keys(b'/resume\r')
        until('Target session')
        keys(b'\x1b')
        until('CLI 默认模型')
        assert not calls(), 'Cancelling must not open a thread'
        keys(b'/resume\r')
        until('Target session')
        keys(b'Target\r')
        assert b'Restored user marker' in until('Restored history marker')
        assert [x['method'] for x in calls()] == ['initialize', 'thread/turns/list']
        keys(b'Continue this conversation\r')
        until('Continued reply marker')
        keys(b'\x11')
        assert proc.wait(timeout=5) == 0
        methods = [x['method'] for x in calls()]
        assert methods == ['initialize', 'thread/turns/list', 'initialize', 'thread/resume', 'turn/start'], methods
        assert all(x['params']['threadId'] == 'target-thread' for x in calls() if x['method'] != 'initialize')
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        os.close(master)
        os.close(slave)
