import os, pty, fcntl, termios, struct, subprocess, tempfile, json, select, time, pathlib, signal
with tempfile.TemporaryDirectory(prefix='rig-tui-') as root:
    pathlib.Path(root,'config.json').write_text(json.dumps(dict(current='demo', agents=[], main='claude', workspaces={'demo':root})))
    state = pathlib.Path(root, 'workspaces', 'demo')
    state.mkdir(parents=True)
    (state / 'sandbox.json').write_text('{"version":1}')
    docker = pathlib.Path(root, 'docker')
    docker.write_text('#!/bin/sh\nexit 1\n')
    docker.chmod(0o700)
    master, slave=pty.openpty()
    original=termios.tcgetattr(slave)
    def size(rows,cols): fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack('HHHH',rows,cols,0,0))
    size(27,113)
    env=dict(os.environ,TERM='xterm-256color',RIG_HOME=root,SSH_TTY='/dev/test',TMUX='',NO_COLOR='1')
    env['PATH'] = root + os.pathsep + env['PATH']
    p=subprocess.Popen(['node','dist/cli.js','start','--tui'],stdin=slave,stdout=slave,stderr=slave,env=env)
    def read(seconds=.4):
        end=time.monotonic()+seconds; out=b''
        while time.monotonic()<end:
            if select.select([master],[],[],.05)[0]: out+=os.read(master,65536)
        return out
    def expect(data,text):
        assert text.encode() in data, (text,data[-2500:])
    try:
        out=read(1.5); expect(out,'\x1b[?1049h'); expect(out,'\x1b[?1002h'); expect(out,'WAR RIG'); expect(out,'工作区'); expect(out,'CLI 默认模型'); expect(out,'Docker 状态不可读')
        for removed in ('发给 Furiosa', '输入任务', 'PgUp/PgDn 阅读', '╭', '╰', '┌', '└', '沙盒进度', 'Enter 发送', 'Ctrl+J 换行', 'Ctrl+V/P 图片'):
            assert removed.encode() not in out
        expect(out,'\x1b[25;5H\x1b[?25h')  # One text row with unchanged vertical padding.
        assert '│'.encode() in out.split(b'\x1b[27;1H', 1)[1].split(b'\x1b[25;5H', 1)[0]  # Divider reaches the footer in the wide layout.
        os.write(master,b'\x1b[20'); time.sleep(.075); os.write(master,'0~/help\r中文草稿\x1b[201~'.encode()); out=read()
        expect(out,'中文草稿'); assert '快捷命令：'.encode() not in out
        os.write(master,b'\x0b'); out=read(); expect(out,'命令面板')
        os.write(master,b'\x1b'); read()
        os.write(master,b'\x7f'); read()
        size(26,110); p.send_signal(signal.SIGWINCH); out=read()
        expect(out,'中文草'); assert '中文草稿'.encode() not in out
        assert '命令面板'.encode() not in out
        os.write(master,'稿'.encode()+b'\x0b'); out=read(); expect(out,'命令面板')
        os.write(master,'帮助\n'.encode()); out=read(); expect(out,'快捷命令：'); expect(out,' ' * 4)
        os.write(master,b'\x7f'); erased=read()
        assert b' ' in erased, erased
        size(25,109); p.send_signal(signal.SIGWINCH); out=read()
        expect(out,'中文草'); assert '中文草稿'.encode() not in out
        assert '命令面板'.encode() not in out
        os.write(master,'稿'.encode()+b'\x0b'); out=read(); expect(out,'命令面板')
        os.write(master,b'\x1b[B\x1b[A\r'); out=read(); expect(out,'查看状态')
        os.write(master,b"\x0b/resume\r"); out=read(); expect(out,"当前工作区没有可恢复的本地会话")
        os.write(master,b'\x1b[5~'); read(); size(22,75); p.send_signal(signal.SIGWINCH); out=read(); expect(out,'WAR RIG'); expect(out,'中文草稿')
        # On the 75-column layout the track is at column 73; row 3 is its top.
        os.write(master, (b'\x0b' + '帮助'.encode() + b'\r') * 8 + b'\x0c')
        out=read(); expect(out,'┃')
        os.write(master,b'\x1b[<0;73;3M\x1b[<0;73;3m'); out=read(); assert out
        os.write(master,b'\x1b[<65;20;5M\x1b[<64;20;5M' * 12); out=read()
        frames = out.split(b'\x1b[?2026h')[1:]
        assert frames
        for frame in frames:
            hidden = frame.index(b'\x1b[?25l')
            painted = frame.index(b'\x1b[1;1H', hidden)
            shown = frame.index(b'\x1b[?25h', painted)
            ended = frame.index(b'\x1b[?2026l', shown)
            assert hidden == 0 and hidden < painted < shown < ended
        os.write(master,b'\x1b[<64;20;5M'); out=read(); assert out
        os.write(master,b'\x0c'); read()
        os.write(master,b'\x1b[<0;73;17M\x1b[<32;73;3M\x1b[<0;73;3m'); out=read(); expect(out,'┃')
        # Row 4 begins with the Rig startup text after dragging to the top.
        os.write(master,b'\x1b[<0;5;4M\x1b[<32;8;4M\x1b[<0;8;4m\x1b[99;6u')
        out=read(); expect(out,'\x1b]52;c;Umln\x07')
        os.write(master,b'\x03'); out=read(); expect(out,'\x1b]52;c;Umln\x07'); assert p.poll() is None
        os.write(master,b'\x0b'+'关闭鼠标操作'.encode()+b'\r'); out=read(); expect(out,'\x1b[?1002l')
        size(23,75); p.send_signal(signal.SIGWINCH); out=read(); expect(out,'中文草稿')
        os.write(master,b'\x11'); out=read(); expect(out,'\x1b[?1049l'); expect(out,'\x1b[?1002l'); expect(out,'\x1b[?2004l'); assert p.wait(timeout=3)==0
        assert termios.tcgetattr(slave)==original
        print('PTY OK: alternate screen, bracketed paste, palette, resize, Ctrl+Q, restored termios')
    finally:
        if p.poll() is None: p.kill(); p.wait()
        os.close(master); os.close(slave)
