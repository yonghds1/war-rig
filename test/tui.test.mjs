import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { terminalInput } from '../dist/ui/tui/input.js';
import { Timeline, pointAt, wrap, widthOf } from '../dist/ui/tui/model.js';

test('bracketed paste never becomes a submit key, even with slow split markers', async () => {
  const keys = [], pastes = [];
  const input = terminalInput((_, key) => keys.push(key.name), text => pastes.push(text));
  try {
    input.data('\x1b[20');
    await new Promise(resolve => setTimeout(resolve, 70));
    input.data('0~/help\r!ignored\r中文\x1b[20');
    await new Promise(resolve => setTimeout(resolve, 70));
    input.data('1~\r');
    assert.deepEqual(pastes, ['/help\r!ignored\r中文']);
    assert.deepEqual(keys, ['return']);
  } finally { input.close(); }
});

test('timeline keeps its reading anchor through updates and narrower reflow', () => {
  const timeline = new Timeline();
  timeline.append('you', '测试测试测试测试测试测试');
  for (let i = 0; i < 10; i++) timeline.append('Furiosa', `line ${i}`);
  timeline.scroll(12, 4, -100);
  timeline.scroll(12, 4, 1);
  const anchor = timeline.visible(12, 4)[0];
  assert.equal(anchor.text, '测试测试测试');
  timeline.update('reply:a', { label: 'Furiosa', text: 'draft', revision: 1, active: true });
  timeline.update('reply:a', { label: 'Furiosa', text: 'final', revision: 3 });
  timeline.update('reply:a', { label: 'Furiosa', text: 'stale', revision: 2 });
  assert.equal(timeline.unread, true);
  assert.equal(timeline.visible(6, 4)[0].id, anchor.id);
  timeline.latest();
  assert.equal(timeline.unread, false);
  assert.ok(timeline.visible(12, 4).some(row => row.text === 'final'));
  assert.deepEqual(wrap('你好世界', 4).map(line => line.text), ['你好', '世界']);
});

test('TUI refuses a pipe instead of silently falling back to Console', () => {
  const result = spawnSync(process.execPath, ['dist/cli.js', 'start', '--tui'], { encoding: 'utf8', input: '' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--tui .*TTY/);
  assert.equal(result.stdout, '');
});

test('TUI takes over a PTY, preserves a pasted draft, and restores the terminal', t => {
  if (process.platform === 'win32') return t.skip('POSIX PTY required');
  if (spawnSync('python3', ['--version']).error) return t.skip('Python 3 required for PTY harness');
  const result = spawnSync('python3', ['test/tui-pty.py'], { encoding: 'utf8', timeout: 18000 });
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
});

test('SGR pointer input is framed across reads without leaking into keys or paste', () => {
  const keys = [], pastes = [], pointers = [];
  const input = terminalInput(text => keys.push(text), text => pastes.push(text), event => pointers.push(event));
  try {
    input.data('a\x1b[<64;7');
    input.data(';4M\x1b[<0;9;5m');
    input.data('\x1b[200~\x1b[<65;2;3M\x1b[201~');
    assert.deepEqual(keys, ['a']);
    assert.deepEqual(pastes, ['\x1b[<65;2;3M']);
    assert.deepEqual(pointers, [
      { button: 64, x: 6, y: 3, release: false }, { button: 0, x: 8, y: 4, release: true },
    ]);
  } finally { input.close(); }
});

test('scrollbar size and position track overflow, seek and bottom follow', async () => {
  const { scrollbar } = await import('../dist/ui/tui/model.js');
  const timeline = new Timeline();
  assert.equal(scrollbar(10, timeline.viewport(60, 10)), undefined);
  for (let i = 0; i < 20; i++) timeline.append('Message', String(i));
  const bottom = scrollbar(10, timeline.viewport(60, 10));
  assert.equal(bottom.start, bottom.travel);
  timeline.seek(60, 10, 0);
  assert.equal(scrollbar(10, timeline.viewport(60, 10)).start, 0);
  timeline.append('Message', 'new');
  assert.equal(timeline.viewport(60, 10).top, 0);
  timeline.seek(60, 10, timeline.viewport(60, 10).bottom);
  assert.equal(timeline.unread, false);
  timeline.append('Message', 'following');
  const view = timeline.viewport(60, 10);
  assert.equal(view.top, view.bottom);
});

test('reply copy preserves markdown and tabs; selection joins soft wraps without added newlines', async () => {
  const { pointAt } = await import('../dist/ui/tui/model.js');
  const timeline = new Timeline();
  const raw = '你好世界\n```ts\n\tfoo()\n```';
  timeline.update('r', { label: 'Furiosa', text: raw, tone: 'agent' });
  timeline.update('live', { label: 'Furiosa', text: 'stream', tone: 'agent', active: true });
  assert.equal(timeline.replies().length, 1);
  assert.equal(timeline.replyText('r'), raw);
  const [, first, second] = timeline.visible(4, 30);
  const parts = timeline.selectionParts({ from: pointAt(second, 4), to: pointAt(first, 0) });
  assert.equal(parts[0].text, '你好世界');
});

test('Ctrl+V and Ctrl+P both attach clipboard images in TUI', async () => {
  const { TuiUi } = await import('../dist/ui/tui/index.js');
  const ui = new TuiUi({ workspace: 'demo', workspaces: [], localChat: 'local', agent: 'codex', channel: '', onOutput() {} });
  let images = 0;
  ui.actions = { image: () => images++ };
  const input = terminalInput((text, key) => ui.key(text, key), () => {});
  try { input.data('\x16\x10'); assert.equal(images, 2); }
  finally { input.close(); }
});

test('pasted image tags are inline and Backspace at the start removes one image', async () => {
  const { TuiUi } = await import('../dist/ui/tui/index.js');
  const ui = new TuiUi({ workspace: 'demo', workspaces: [], localChat: 'local', agent: 'codex', channel: '', onOutput() {} });
  let count = 2;
  ui.actions = { attachments: () => count, removeImage: () => count-- };
  ui.insert('中文');
  assert.equal(ui.layout().draft[0].text, '[#图片1] [#图片2] 中文');
  ui.key('', { name: 'home' });
  ui.key('', { name: 'backspace' });
  assert.equal(ui.layout().draft[0].text, '[#图片1] 中文');
  assert.equal(ui.draft, '中文');
});

test('reply bursts reveal whole graphemes and catch up without extending the deadline', async () => {
  const { ReplyReveal } = await import('../dist/ui/tui/reveal.js');
  let now = 0;
  const reveal = new ReplyReveal(() => now);
  const cluster = '👩‍💻';
  const burst = cluster.repeat(19);
  const first = reveal.receive(burst, false);
  assert.ok(first.length > 0 && first.length < burst.length);
  assert.equal(first.length % cluster.length, 0);
  assert.equal(reveal.receive(burst.repeat(2), false), first);
  now = 33;
  assert.ok(reveal.frame().length > first.length);
  now = 180;
  assert.equal(reveal.frame(), burst.repeat(2));
  assert.equal(reveal.pending, false);
  assert.equal(reveal.receive(burst.repeat(2) + '好', false), burst.repeat(2) + '好');
  assert.equal(reveal.receive('改写后的终稿', true), '改写后的终稿');
  assert.equal(reveal.pending, false);
});

test('interleaved timeline reveals retain terminal source and ignore late revisions', () => {
  const timeline = new Timeline();
  timeline.update('a', { label: 'Furiosa', tone: 'agent', text: 'abcdef', active: true, revision: 1 }, 'ab');
  timeline.update('b', { label: 'Furiosa', tone: 'agent', text: '另一个回合', active: true, revision: 1 }, '另一');
  timeline.reveal('b', '另一个');
  assert.equal(timeline.replyText('a'), undefined);
  timeline.update('a', { label: 'Furiosa', tone: 'agent', text: '**终稿**', active: false, revision: 2 });
  assert.equal(timeline.accepts('a', 3), false);
  assert.equal(timeline.accepts('b', 1), false);
  timeline.reveal('a', '旧文本');
  assert.equal(timeline.replyText('a'), '**终稿**');
  assert.deepEqual(timeline.visible(80, 20).filter(row => !row.heading && !row.spacer).map(row => row.text), ['终稿', '另一个']);
});

test('agent markdown separates styled display, drag copy and original reply', () => {
  const timeline = new Timeline();
  const source = '# 中文\n\n**粗体** 和 `代码`\n\n```js\n  const x = 1;\n```';
  timeline.update('markdown', { label: 'Agent', text: source, tone: 'agent' });
  const rows = timeline.visible(40, 30);
  assert.ok(rows.find(row => row.text === '中文').spans.some(span => span.style.role === 'heading1'));
  assert.ok(rows.some(row => row.text === '  const x = 1;'));
  assert.equal(timeline.replyText('markdown'), source);
  const at = rows.find(row => row.text === '粗体 和 代码').offset;
  assert.equal(timeline.selectionParts({ from: { id: 'markdown', offset: at + 7 }, to: { id: 'markdown', offset: at } })[0].text, '粗体 和 代码');
});

test('streamed unclosed code and final markdown rewrite reproject cleanly', () => {
  const timeline = new Timeline();
  timeline.update('r', { label: 'Agent', text: '```sh\n  echo 中文', tone: 'agent', active: true, revision: 1 });
  assert.ok(timeline.visible(30, 20).some(row => row.text === '  echo 中文'));
  assert.equal(timeline.replyText('r'), undefined);
  timeline.update('r', { label: 'Agent', text: '完成\n====', tone: 'agent', revision: 2 });
  assert.ok(timeline.visible(30, 20).some(row => row.text === '完成'));
  assert.ok(!timeline.visible(30, 20).some(row => row.text.includes('echo')));
});

test('markdown table aligns terminal cells and keeps selection offsets through narrow reflow', () => {
  const timeline = new Timeline();
  const source = '| 名 | 值 |\n| --- | --- |\n| **中文** | 长内容测试 |\n| x | y |';
  timeline.update('table', { label: 'Agent', tone: 'agent', text: source });
  const wide = timeline.visible(30, 30).filter(row => row.text.includes('│'));
  assert.equal(wide.length, 3);
  assert.deepEqual(wide.map(row => widthOf(row.text.split('│')[0])), [5, 5, 5]);
  const select = row => ({ from: pointAt(row, 0), to: pointAt(row, widthOf('中文')) });
  const selection = select(wide[1]);
  const narrow = timeline.visible(8, 30);
  assert.ok(narrow.every(row => widthOf(row.text) <= 8));
  const chinese = narrow.find(row => row.text === '中文');
  assert.ok(chinese.spans.some(span => span.style.bold));
  assert.deepEqual(select(chinese), selection);
  assert.equal(timeline.selectionParts(selection)[0].text, '中文');
  assert.equal(timeline.replyText('table'), source);
});

test('fenced code highlights without modifying text; unknown languages and NO_COLOR stay readable', async () => {
  const { projectMarkdown } = await import('../dist/ui/tui/markdown.js');
  const code = '  const msg = "中文 <&>";';
  const source = `\`\`\`js\n${code}\n\`\`\``;
  const { defaultTheme, terminalStyle } = await import('../dist/ui/tui/theme.js');
  const rendered = projectMarkdown(source);
  assert.equal(rendered.text, `js\n${code}`);
  assert.ok(rendered.spans.some(({ start, end, style }) => style.role === 'keyword' && rendered.text.slice(start, end) === 'const'));
  assert.ok(!projectMarkdown(source.replace('```js', '```unknown')).spans.some(span => span.style.role === 'keyword'));
  const custom = { ...defaultTheme, keyword: { color: 'red', bold: true } };
  assert.equal(terminalStyle(custom.keyword, true).color, 'red');
  assert.deepEqual(terminalStyle({ ...custom.keyword, ...custom.code, ...custom.selection }, false),
    { bold: true, inverse: true, defaultColor: true, bgDefaultColor: true });
});

test('late markdown definition keeps reading anchor and reverse selection on unchanged content', () => {
  const timeline = new Timeline();
  const before = '[链接][ref]\n\n阅读这里 👋\n\n其他内容\n\n末尾';
  const update = (text, revision, active) => timeline.update('r', { label: 'Agent', tone: 'agent', text, revision, active });
  update(before, 1, true);
  const all = timeline.visible(50, 40);
  const index = all.findIndex(row => row.text === '阅读这里 👋');
  const row = all[index];
  timeline.seek(50, 3, index);
  timeline.selection = { from: pointAt(row, widthOf(row.text)), to: pointAt(row, 0) };
  timeline.reveal('r', before + '\n\n[ref]: https://example.com');
  assert.equal(timeline.visible(50, 3)[0].text, row.text);
  assert.equal(timeline.selectionParts(timeline.selection)[0].text, row.text);
  update('新开头\n\n' + before + '\n\n[ref]: https://example.com', 2, false);
  assert.equal(timeline.visible(50, 3)[0].text, row.text);
  assert.equal(timeline.selectionParts(timeline.selection)[0].text, row.text);
});

test('streaming Markdown preserves a draft and reading interactions in a PTY', t => {
  if (process.platform === 'win32') return t.skip('POSIX PTY required');
  if (spawnSync('python3', ['--version']).error) return t.skip('Python 3 required for PTY harness');
  const result = spawnSync('python3', ['test/tui-stream-pty.py'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
});

test('sidebar drag selection and sandbox status copy survive resize in a PTY', t => {
  if (process.platform === 'win32') return t.skip('POSIX PTY required');
  if (spawnSync('python3', ['--version']).error) return t.skip('Python 3 required for PTY harness');
  const result = spawnSync('python3', ['test/tui-stream-pty.py', '--sidebar'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
});

test('cached markdown reflow agrees with cold layout after late style and text changes', () => {
  const live = new Timeline();
  const initial = '[早期链接][ref]\n\n## 标题\n\n' + '中文与 **重点** 👋\n\n'.repeat(50);
  const snapshots = [initial, initial + '新段落', initial + '新段落\n\n[ref]: https://example.org', initial.replace('## 标题', '普通文本'), '```js\nconst a = 1;'];
  const block = { label: 'Agent', tone: 'agent', active: true };
  live.update('r', { ...block, text: initial });
  for (const text of snapshots) {
    live.reveal('r', text);
    const cold = new Timeline();
    cold.update('r', { ...block, text });
    assert.deepEqual(live.visible(24, 500), cold.visible(24, 500));
  }
});

test('cached layout agrees with cold reflow when appending after or modifying a table', () => {
  const initial = '| 名 | 值 |\n| --- | --- |\n| **中文** | 1234 |\n\n正文\n\n尾部';
  for (const width of [8, 40]) {
    const live = new Timeline();
    const block = { label: 'Agent', tone: 'agent', active: true };
    live.update('r', { ...block, text: initial });
    live.visible(width, 100);
    for (const text of [initial + '继续', initial + '\n\n更多', initial.replace('1234', '宽度变化')]) {
      live.reveal('r', text);
      const cold = new Timeline();
      cold.update('r', { ...block, text });
      assert.deepEqual(live.visible(width, 100), cold.visible(width, 100));
    }
  }
});

test('clipboard image errors stay above the input panel and leave chat history untouched', async () => {
  const { TuiUi } = await import('../dist/ui/tui/index.js');
  const ui = new TuiUi({ workspace: 'demo', localChat: 'local', workspaces: ['demo'], agent: 'codex', channel: 'local', onOutput() {} });
  const oldColumns = process.stdout.columns, oldRows = process.stdout.rows;
  Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 80 });
  Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 24 });
  try {
    ui.showInputError('剪贴板中没有图片');
    const baseline = ui.layout();
    assert.equal(baseline.noticeHeight, 1);
    assert.ok(baseline.editY - baseline.noticeY >= 2);
    assert.equal(ui.timeline.viewport(70, 20).total, 0);
    ui.clearInputNotice();
    assert.equal(ui.layout().noticeHeight, 0);
  } finally {
    ui.clearInputNotice();
    Object.defineProperty(process.stdout, 'columns', { configurable: true, value: oldColumns });
    Object.defineProperty(process.stdout, 'rows', { configurable: true, value: oldRows });
  }
});



test('local Codex summary is folded, renders Markdown on expansion, and stays out of reply copy', async () => {
  const { TuiUi } = await import('../dist/ui/tui/index.js');
  const ui = new TuiUi({ workspace: 'demo', localChat: 'local', workspaces: ['demo'], agent: 'codex', channel: 'local', onOutput() {} });
  const session = { sessionId: 'turn', workspace: 'demo', chat: 'local' };
  const summary = (delta, index = 0, chat = 'local') => ui.render({ kind: 'reasoning.summary', session: { ...session, chat }, itemId: 'item', index, delta });
  summary('**检查');
  summary('配置**');
  summary('`结果`', 1);
  summary('远程摘要', 2, 'remote');
  const rows = () => ui.timeline.visible(40, 20);
  assert.deepEqual(rows().map(row => row.text), ['Furiosa · 回复中', '▸ 推理摘要']);
  ui.timeline.toggleActivity(rows()[1].id);
  assert.ok(rows().some(row => row.text === '检查配置' && row.spans.some(span => span.style.bold)));
  assert.ok(rows().some(row => row.text === '结果'));
  assert.ok(!rows().some(row => row.text.includes('远程摘要')));
  assert.deepEqual(ui.timeline.replies(), []);
});


test('assistant turn groups summary and answer around interleaved notices', () => {
  const timeline = new Timeline();
  timeline.update('s', { turn: 'r', label: '推理摘要', text: '检查', tone: 'reasoning', expanded: false });
  timeline.append('通知', '后台完成');
  timeline.update('r', { turn: 'r', label: 'Furiosa', text: '**正文**', tone: 'agent' });
  assert.deepEqual(timeline.visible(50, 40).filter(row => !row.spacer).map(row => row.text), ['Furiosa', '▸ 推理摘要', '正文', '通知', '后台完成']);
  assert.equal(timeline.replyText('r'), '**正文**');
});

test('application operations update one card per attempt', async () => {
  const { TuiUi } = await import('../dist/ui/tui/index.js');
  const ui = new TuiUi({ workspace: 'demo', localChat: 'local', workspaces: ['demo'], agent: 'codex', channel: 'local', onOutput() {} });
  const event = { kind: 'operation.state', operation: 'app.start', workspace: 'demo', operationId: 'a' };
  ui.render({ ...event, status: 'running', phase: 'starting', text: '启动服务' });
  ui.render({ ...event, status: 'running', phase: 'health', text: '检查健康' });
  ui.render({ ...event, operationId: 'b', status: 'running', phase: 'starting', text: '另一次启动' });
  ui.render({ ...event, status: 'succeeded', text: '已就绪', preview: [] });
  const rows = ui.timeline.visible(50, 20).filter(row => !row.spacer);
  assert.deepEqual(rows.filter(row => !row.heading).map(row => row.text), ['已就绪', '另一次启动']);
});

test('expanded task cards render the result Markdown and preserve literal progress', () => {
  const timeline = new Timeline();
  timeline.activity('task:a', '任务', '阶段 **原文**');
  timeline.activity('task:a', '任务完成', '', '- **模式证据**：`preview`');
  assert.deepEqual(timeline.visible(60, 20).map(row => row.text), ['▸ 任务完成']);
  timeline.toggleActivity('task:a');
  const rows = timeline.visible(60, 20);
  assert.ok(rows.some(row => row.text === '阶段 **原文**'));
  const result = rows.find(row => row.text === '• 模式证据：preview');
  assert.ok(result?.spans.some(span => span.style.bold));
  assert.ok(result.spans.some(span => span.style.role === 'inlineCode'));
  assert.deepEqual(timeline.replies(), []);
});

test('redraw restores every ASCII cell after a wide-character frame', async () => {
  const { TuiUi } = await import('../dist/ui/tui/index.js');
  const { default: termkit } = await import('terminal-kit');
  const { default: xterm } = await import('@xterm/headless');
  const { PassThrough } = await import('node:stream');
  const ui = new TuiUi({ workspace: 'demo', localChat: 'local', workspaces: ['demo'], agent: 'codex', channel: 'local', onOutput() {} });
  const { width, height } = ui.layout();
  const output = new PassThrough();
  output.columns = width + 1;
  output.rows = height;
  const terminal = termkit.createTerminal({ stdout: output, stdin: new PassThrough(), generic: 'xterm-256color' });
  ui.screen = new termkit.ScreenBuffer({ dst: terminal, width, height });
  const emulator = new xterm.Terminal({ cols: width + 1, rows: height, allowProposedApi: true });
  let frame = '';
  output.on('data', chunk => { frame += chunk.toString(); });
  const paint = async () => {
    frame = '';
    ui.draw();
    await new Promise(resolve => emulator.write(frame, resolve));
  };
  const assertCodeRow = (y, text) => {
    const line = emulator.buffer.active.getLine(y);
    for (let x = 0; x <= text.length; x++) {
      const cell = line.getCell(4 + x);
      assert.equal(cell.getChars(), text[x] ?? ' ', `row ${y}, column ${4 + x}`);
      assert.equal(cell.getWidth(), 1);
      const color = process.env.NO_COLOR === undefined;
      assert.equal(cell.getFgColor(), color ? 252 : -1);
      assert.equal(cell.getBgColor(), color ? 235 : -1);
      assert.ok(!cell.isInverse());
    }
  };
  try {
    for (const line of ['echo xyz', '中文测试', 'echo xyz']) {
      ui.timeline.update('reply', { label: 'Agent', tone: 'agent', text: '```unknown\n' + line + '\n```' });
      await paint();
      if (line === 'echo xyz') assertCodeRow(4, line);
      else assert.equal(emulator.buffer.active.getLine(4).translateToString(true).slice(4).trimEnd(), line);
    }
    for (let i = 0; i < 12; i++) {
      ui.timeline.append('Agent', '中文测试 **中英混排**\n\n```unknown\necho xyz\n```', 'agent');
    }
    const { content, body } = ui.layout();
    const { bottom } = ui.timeline.viewport(content, body);
    for (const top of [0, bottom, 1, bottom - 1, 2, bottom, 0]) {
      ui.timeline.seek(content, body, top);
      await paint();
      const rows = ui.timeline.visible(content, body);
      assert.ok(rows.some(row => row.text === 'echo xyz'));
      rows.forEach((row, index) => {
        if (row.text === 'echo xyz') assertCodeRow(index + 2, row.text);
        if (row.spacer) {
          const line = emulator.buffer.active.getLine(index + 2);
          assert.equal(line.translateToString(false, 0, content + 4).trim(), '');
          for (let x = 0; x < content + 4; x++) {
            const cell = line.getCell(x);
            assert.ok(cell.isBgDefault());
            assert.ok(!cell.isInverse());
          }
        }
      });
    }
  } finally { emulator.dispose(); }
});

test('TUI resume picker cancels safely and reopens the selected Codex thread', t => {
  if (process.platform === 'win32') return t.skip('POSIX PTY required');
  if (spawnSync('python3', ['--version']).error) return t.skip('Python 3 required for PTY harness');
  const result = spawnSync('python3', ['test/tui-resume-pty.py'], { encoding: 'utf8', timeout: 45000 });
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
});

test('status footer shows configured model and safely abbreviates workspace paths', async () => {
  const { statusFooter } = await import('../dist/ui/tui/footer.js');
  const { homedir } = await import('node:os');
  assert.equal(statusFooter('claude', 'sonnet', `${homedir()}/project`, 90), 'Claude Code sonnet   ~/project');
  assert.match(statusFooter('codex', undefined, '/workspace/demo', 90), /codex CLI 默认模型.*\/workspace\/demo/);
  for (let width = 0; width < 80; width++) {
    const text = statusFooter('claude', 'very-long-model-name', '/very/long/中文目录/project', width);
    assert.ok(widthOf(text) <= width, `${width}: ${text}`);
    assert.ok(!/[\r\n\x1b]/.test(text));
  }
  assert.match(statusFooter('codex', 'model', '/very/long/中文目录/project', 35), /….*project$/);
});

test('footer directory follows workspace changes and newline shortcuts still edit drafts', async () => {
  const { TuiUi } = await import('../dist/ui/tui/index.js');
  const { statusFooter } = await import('../dist/ui/tui/footer.js');
  const ui = new TuiUi({ workspace: 'one', directories: { one: '/projects/one', two: '/projects/two' }, model: 'actual-model', workspaces: ['one', 'two'], localChat: 'local', agent: 'codex', channel: '', onOutput() {} });
  ui.render({ kind: 'workspace.changed', workspace: 'two' });
  assert.match(statusFooter(ui.options.agent, ui.options.model, ui.options.directories[ui.workspace], 100), /actual-model.*\/projects\/two/);
  let submitted;
  ui.actions = { attachments: () => 0, send: text => { submitted = text; } };
  ui.insert('first');
  ui.key('', { ctrl: true, name: 'enter' });
  ui.insert('second');
  ui.key('', { ctrl: true, name: 'j' });
  assert.equal(ui.draft, 'first\nsecond\n');
  assert.equal(submitted, undefined);
  ui.key('', { name: 'return' });
  assert.equal(submitted, 'first\nsecond\n');
});

test('TUI sandbox refresh replaces stale failures with readiness and ignores prior-workspace results', async () => {
  const { TuiUi } = await import('../dist/ui/tui/index.js');
  const ui = new TuiUi({ workspace: 'one', workspaces: ['one', 'two'], localChat: 'local', agent: 'codex', channel: '', onOutput() {} });
  let resolveOne;
  ui.setSandboxStatusReader(name => name === 'one'
    ? new Promise(resolve => { resolveOne = resolve; })
    : Promise.resolve('就绪 · 可派发 codex'));
  ui.render({ kind: 'progress', scope: 'sandbox', workspace: 'one', text: 'Codex 探测超时（60 秒）' });
  ui.render({ kind: 'workspace.changed', workspace: 'two' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.sandbox, '就绪 · 可派发 codex');
  resolveOne('Codex 探测超时（60 秒）');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.sandbox, '就绪 · 可派发 codex');
  ui.close();
});

test('toolbar shares precise clickable tabs across pages and keeps branding minimal', async () => {
  const { toolbar } = await import('../dist/ui/tui/toolbar.js');
  const { defaultTheme, terminalStyle } = await import('../dist/ui/tui/theme.js');
  for (const terminal of [false, true]) for (const unread of [false, true]) {
    const view = toolbar(terminal, unread);
    assert.deepEqual(view.tabs.map(t => t.active), [!terminal, terminal]);
    for (const tab of view.tabs) assert.equal(tab.width, widthOf(tab.text));
    assert.ok(view.tabs[1].x > view.tabs[0].x + view.tabs[0].width);
    assert.ok(!view.tabs.map(t => t.text).join('').includes('workspace'));
  }
  assert.notDeepEqual(defaultTheme.tabActive, defaultTheme.tabInactive);
  assert.equal(terminalStyle(defaultTheme.tabActive, false).bold, true);
  assert.equal(terminalStyle(defaultTheme.tabActive, false).bgColor, undefined);
});

test('chat uses available terminal width and sidebar divider supports bounded dragging', async () => {
 const { TuiUi } = await import('../dist/ui/tui/index.js');
 const oldColumns=Object.getOwnPropertyDescriptor(process.stdout,'columns');
 const columns=value=>Object.defineProperty(process.stdout,'columns',{configurable:true,value});
 try {
  columns(180);
  const ui=new TuiUi({workspace:'demo',workspaces:[],localChat:'local',agent:'codex',channel:'',onOutput(){}});
  ui.restoreDraft('preserved 中文');
  let view=ui.layout();assert.equal(view.side,28);assert.ok(view.content>104);
  const wide=view.content;
  ui.pointer({x:view.leftWidth,y:4,button:0,release:false});
  ui.pointer({x:view.leftWidth-12,y:4,button:32,release:false});
  view=ui.layout();assert.equal(view.side,40);assert.equal(view.content,wide-12);
  ui.pointer({x:0,y:4,button:32,release:false});assert.equal(ui.layout().side,60);
  ui.pointer({x:179,y:4,button:32,release:false});assert.equal(ui.layout().side,22);
  ui.pointer({x:179,y:4,button:0,release:true});
  ui.pointer({x:0,y:4,button:32,release:false});assert.equal(ui.layout().side,22);
  columns(220);assert.ok(ui.layout().content>wide);
  columns(75);assert.equal(ui.layout().side,0);assert.equal(ui.layout().content,67);
  columns(180);assert.equal(ui.layout().side,22);
  assert.equal(ui.draft,'preserved 中文');
 } finally {
  if(oldColumns)Object.defineProperty(process.stdout,'columns',oldColumns);else delete process.stdout.columns;
 }
});

test('main model display uses scoped backend identity rather than worker or startup config',async()=>{
 const {TuiUi}=await import('../dist/ui/tui/index.js');
 const ui=new TuiUi({workspace:'a',workspaces:[],localChat:'local',agent:'claude',model:'old',channel:'',onOutput(){}});
 ui.render({kind:'main.model',workspace:'a',chat:'channel',provider:'codex',model:'wrong',source:'reported'});
 assert.equal(ui.mainIdentities.size,0);
 ui.render({kind:'main.model',workspace:'b',chat:'local',provider:'codex',model:'other',source:'reported'});
 assert.match(ui.sidebarFields().join(' '),/主 Agent  Claude Code/);
 ui.setModel('pending');
 ui.render({kind:'main.model',workspace:'a',chat:'local',provider:'claude',model:'actual-sonnet',source:'reported'});
 assert.equal(ui.workspaceModels.has('a'),false);
 assert.equal(ui.mainIdentities.get('a').model,'actual-sonnet');
 ui.render({kind:'main.model',workspace:'a',chat:'local',provider:'codex',model:'selected',source:'requested'});
 assert.match(ui.mainIdentities.get('a').model,/请求/);
 ui.render({kind:'main.model',workspace:'a',chat:'local',provider:'codex',source:'requested'});
 assert.equal(ui.mainIdentities.get('a').model,undefined);
});

test('slash recommendations complete without sending and Escape preserves the draft', async () => {
  const { TuiUi } = await import('../dist/ui/tui/index.js');
  const ui = new TuiUi({ workspace:'a', localChat:'local', workspaces:[], agent:'claude', channel:'', onOutput(){} });
  const sent = [];
  ui.actions = { attachments:()=>0, send:text=>sent.push(text), interrupt:()=>assert.fail('unexpected interrupt') };
  ui.restoreDraft('/mo');
  assert.deepEqual(ui.layout().suggestions.map(([name])=>name), ['/model']);
  ui.key('', {name:'escape'});
  assert.equal(ui.draft, '/mo');
  assert.equal(ui.layout().suggestions.length, 0);
  ui.restoreDraft('/');
  ui.key('', {name:'down'});
  ui.key('', {name:'tab'});
  assert.equal(ui.draft, '/resume');
  assert.deepEqual(sent, []);
  ui.key('', {name:'return'});
  assert.deepEqual(sent, ['/resume']);
  ui.restoreDraft('/model sonnet');
  assert.equal(ui.layout().suggestions.length, 0);
});

test('sidebar wraps sandbox up to 3 lines, caps overflowing projects, and restores task summary on workspace switch', async () => {
  const { TuiUi } = await import('../dist/ui/tui/index.js');
  const { formatSandboxStatus } = await import('../dist/sandbox/index.js');
  assert.equal(formatSandboxStatus({ state: 'not_running', agents: [] }, { hasActiveSandbox: false, hasDraft: false }), '尚未配置沙盒');
  assert.equal(formatSandboxStatus({ state: 'not_running', agents: [] }, { hasActiveSandbox: false, hasDraft: true }), '待启用沙盒草稿');
  assert.equal(formatSandboxStatus({ state: 'not_running', agents: [] }, { hasActiveSandbox: true }), '容器未运行');

  const ui = new TuiUi({ workspace: 'a', workspaces: ['a', 'b'], localChat: 'local', agent: 'codex', channel: '', onOutput() {} });
  let resolveOld;
  ui.setSandboxStatusReader(() => new Promise(resolve => { resolveOld = resolve; }));
  ui.render({ kind: 'progress', scope: 'sandbox', workspace: 'a', text: '沙盒配置第一段需要折行展示很多个字符来验证最多保留三行不会在插入项目区块后被截成一行' });
  resolveOld('过期的旧状态');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(ui.sidebarFields().join('\n'), /沙盒配置第一段/);

  ui.render({
    kind: 'project.snapshot', workspace: 'a',
    snapshot: {
      checkedAt: 'now', availability: 'observed',
      projects: Array.from({ length: 6 }, (_, i) => ({ name: `repo-${i}`, path: `repo-${i}`, isGit: true, branch: 'main', head: '12345678', dirty: false })),
    },
  });
  const layout = ui.sidebarLayout(26, 25);
  assert.ok(layout.rows.filter(r => r.text.includes('沙盒配置') || r.text.includes('来验证') || r.text.includes('不会被')).length >= 2);
  assert.ok(layout.rows.some(r => r.text.includes('另有')));
  assert.ok(layout.rows.some(r => r.text === '应用预览'));
  assert.ok(layout.rows.some(r => r.text === '最近任务'));

  ui.render({ kind: 'task.state', workspace: 'a', taskId: 't-100', status: 'running', summary: 'test' });
  ui.render({ kind: 'workspace.changed', workspace: 'b' });
  assert.equal(ui.task, undefined);
  ui.render({ kind: 'workspace.changed', workspace: 'a' });
  assert.deepEqual(ui.task, { id: 't-100', text: '执行中' });
  assert.match(ui.sidebarFields().join('\n'), /外部渠道  未配置/);
  ui.close();
});
