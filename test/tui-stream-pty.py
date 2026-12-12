import base64, fcntl, json, os, pathlib, pty, select, signal, struct, subprocess, termios, time, sys

master, slave = pty.openpty()
reader, writer = os.pipe()
original = termios.tcgetattr(slave)

def size(rows, cols):
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))

size(25, 110)
fixture = pathlib.Path('test/fixtures/tui-stream.fixture').read_text()
env = dict(os.environ, TERM='xterm-256color', SSH_TTY='/dev/test', TMUX='', NO_COLOR='1', RIG_TEST_FD=str(reader))
sandbox = '容器运行中，Codex 执行配置与上次核验不一致，请运行 rig workspace doctor 重新核验'
sidebar = '--sidebar' in sys.argv
summary = '运行中 · Agent 未核验'
if sidebar:
    env['RIG_TEST_SANDBOX'] = sandbox
p = subprocess.Popen(['node', '--input-type=module', '-e', fixture], stdin=slave, stdout=slave, stderr=slave, env=env, pass_fds=(reader,))
os.close(reader)

def until(*values):
    wanted = [value.encode() if isinstance(value, str) else value for value in values]
    result = b''
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        if select.select([master], [], [], .05)[0]:
            result += os.read(master, 65536)
            if all(value in result for value in wanted):
                return result
    raise AssertionError((values, result[-4000:]))

def keys(text):
    os.write(master, text.encode() if isinstance(text, str) else text)

def reply(text, kind='delta'):
    os.write(writer, (json.dumps(dict(type=kind, text=text)) + '\n').encode())

def clipboard(text):
    return b'\x1b]52;c;' + base64.b64encode(text.encode()) + b'\x07'

try:
    if sidebar:
        until('WAR RIG', 'Agent')
        keys(b'\x1b[<0;83;13M\x1b[<32;108;13M\x1b[<0;108;13m\x1b[99;6u')
        until(clipboard(summary))
        size(26, 125)
        p.send_signal(signal.SIGWINCH)
        until('WAR RIG')
        keys(b'\x1b[99;6u')
        until(clipboard(summary))
        keys(b'\x0b' + '复制沙盒状态'.encode() + b'\r')
        until(clipboard(sandbox))
    else:
        until('WAR RIG')
        keys('保留草稿')
        until('保留草稿')
        initial = '锚点文字\n\n' + '\n\n'.join('流式段落 %02d' % i for i in range(25)) + '\n\n独立尾标'
        reply(initial)
        until('独立尾标')
        reply(initial + '\n\n```sh\n  echo 分片')
        until('echo', '分片')
        keys(b'\x1b[5~' * 6)
        until('锚点文字')
        # The first body row is the reply heading, followed by the selectable anchor.
        keys(b'\x1b[<0;5;4M\x1b[<32;13;4M\x1b[<0;13;4m\x1b[99;6u')
        until(clipboard('锚点文字'))
        reply(initial + '\n\n```sh\n  echo 分片\n```\n\n| 名 | 值 |\n| --- | --- |\n| 中文 | 表格 |')
        until('条新内容')
        size(22, 75)
        p.send_signal(signal.SIGWINCH)
        until('锚点文字', '保留草稿')
        keys(b'\x0c')
        until('表格')
        final = '插入开头\n\n' + initial + '\n\n**最终结果**'
        reply(final, 'complete')
        keys(b'\x0c')
        until('最终结果')
        keys(b'\x0b' + '复制最近回复'.encode() + b'\r')
        until(clipboard(final))
    keys(b'\x11')
    until(b'\x1b[?1049l')
    os.close(writer)
    writer = None
    assert p.wait(timeout=3) == 0
    assert termios.tcgetattr(slave) == original
finally:
    if p.poll() is None:
        p.kill()
        p.wait()
    for fd in (writer, master, slave):
        if fd is not None: os.close(fd)
