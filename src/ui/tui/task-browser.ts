import { toolActivityLabel } from './tool-activity.js';
import { agentDisplayName } from '../../agents/identity.js';
import { taskTimeoutLabel } from '../../runtime/task-deadline.js';
import { duration, taskRunning, taskModelLabel, taskStatus, type TaskSnapshot } from '../../host/task-tracking.js';
import type { Pointer } from './input.js';
import { cleanText, pointAt, selectionParts, selectionHighlight, selectionOffsetMapping, type Selection, wrap, scrollbar } from './model.js';

// Navigation is separate from draft editing and task execution.
export class TaskBrowser {
  selected = 0;
  taskId?: string;
  offset = 0;
  total = 0;
  private drag?: number;
  private expanded = new Set<string>();
  private document = '';
  private documentId?: string;
  private wrapped?: { width: number; lines: ReturnType<typeof wrap> };
  private part?: ReturnType<typeof selectionParts>[number];
  private visible: ReturnType<typeof wrap> = [];
  private selection?: Selection;
  private selecting = false;
  clearSelection() {
    const hadSelection = !!this.selection;
    this.selection = undefined;
    this.part = undefined;
    this.selecting = false;
    return hadSelection;
  }
  private selectedPart() {
    if (!this.selection || !this.taskId) return;
    return this.part ??= selectionParts([{ id: this.taskId }], this.selection, () => this.document)[0];
  }
  selectedText() { return this.selectedPart()?.text ?? ''; }
  highlight(index: number) {
    const row = this.visible[index];
    return row && selectionHighlight(row, this.selectedPart());
  }
  header(tasks: TaskSnapshot[]) {
    const t = tasks.find(task => task.taskId === this.taskId);
    if (!t) return '子任务详情';
    const now = Date.now();
    const elapsed = t.startedAt && taskRunning(t.status) ? ` · 已运行 ${duration(now - t.startedAt)}` : '';
    const event = t.status === 'running' ? (t.lastEventAt ? ` · 最近事件 ${duration(now - t.lastEventAt)}前` : ' · 尚未收到执行事件') : '';
    return `${taskStatus(t.status)} · ${t.taskId}${elapsed}${event} · ${taskModelLabel(t)}`;
  }
  key(name: string, tasks: TaskSnapshot[], pageSize = 10): boolean {
    if (name === 'escape' || name === 'left') {
      if (this.taskId) { this.taskId = undefined; this.offset = 0; return true; }
      return false;
    }
    if (this.taskId) {
      if (/^[2-4]$/.test(name)) {
        if (this.expanded.has(name)) this.expanded.delete(name);
        else this.expanded.add(name);
      }
      if (name === 'up') this.offset = Math.max(0, this.offset - 1);
      if (name === 'down') this.offset++;
      if (name === 'pageup') this.offset = Math.max(0, this.offset - pageSize);
      if (name === 'pagedown') this.offset += pageSize;
      if (name === 'home') this.offset = 0;
      if (name === 'end') this.offset = Number.MAX_SAFE_INTEGER;
    } else {
      this.selected = Math.max(0, Math.min(tasks.length - 1, this.selected));
      if (name === 'up') this.selected = Math.max(0, this.selected - 1);
      if (name === 'down') this.selected = Math.max(0, Math.min(tasks.length - 1, this.selected + 1));
      if (name === 'return' || name === 'enter' || name === 'right') this.taskId = tasks[this.selected]?.taskId;
    }
    return true;
  }
  rows(tasks: TaskSnapshot[], width: number, height: number): string[] {
    if (!this.taskId) {
      this.selected = Math.max(0, Math.min(tasks.length - 1, this.selected));
      const first = Math.max(0, this.selected - height + 1);
      return tasks.length ? tasks.slice(first, first + height).map((t, i) => `${first + i === this.selected ? '›' : ' '} ${t.taskId} · ${taskStatus(t.status)} · ${taskModelLabel(t)} · ${cleanText(t.summary ?? '').replaceAll('\n', ' ')}`) : ['暂无子任务'];
    }
    const t = tasks.find(t => t.taskId === this.taskId);
    const section = (key: string, title: string, content: string[]) => [
      `${this.expanded.has(key) ? '▾' : '▸'} ${key} ${title}`,
      ...(this.expanded.has(key) ? content : []),
    ];
    const activities = t?.recentActivities ?? [];
    const text = t ? [
      ...(taskRunning(t.status) ? ['最近活动', t.activity ?? activities.at(-1) ?? '暂无'] : ['最终结果', t.detail ?? '未返回结果']),
      `脚本阶段（非实时）：${t.stageReport ? `${t.stageReport.text} · 收到于 ${new Date(t.stageReport.receivedAt).toLocaleTimeString()}` : '暂无阶段证据'}`,
      '业务验收：未由 Rig 确认，请查看任务验证结果',
      '', '最近活动记录', ...activities.slice(-5).reverse().map(line => toolActivityLabel(line)),
      '', '补充消息', ...(t.inputs ?? []).map(input => `${({ queued: '已排队', delivering: '正在处理', processed: '回合已结束', unprocessed: '未处理', withdrawn: '已撤回' } as Record<string, string>)[input.state] ?? input.state} · ${input.text}`),
      '', '执行记录', t.output ?? '暂无输出',
      ...section('2', '原始任务要求', [t.summary ?? '未记录']),
      ...section('3', '全部活动（缓存）', activities.length ? [...activities].reverse().map(line => toolActivityLabel(line)) : ['暂无']),
      ...section('4', '任务信息', [
        `执行总时限：${t.timeoutMinutes === undefined ? '未记录' : taskTimeoutLabel(t.timeoutMinutes)}${t.deadlineAt ? ` · 截止 ${new Date(t.deadlineAt).toISOString()}` : ''}`,
        `请求模型：${agentDisplayName(t.agent ?? 'agent')} ${t.requestedModel ?? 'CLI 默认'}`,
        `后端会话：${t.providerSessionId ?? '尚未获取'}`,
        `受理：${t.acceptedAt ?? '未知'}`, `最近事件：${t.lastEventAt ? new Date(t.lastEventAt).toISOString() : '暂无'}`,
      ]),
    ].join('\n') : '该任务已不在当前缓存中';
    const document = cleanText(text);
    if (this.documentId !== this.taskId) this.clearSelection();
    else if (document !== this.document && this.selection) {
      const original = this.selectedText();
      const move = selectionOffsetMapping(this.taskId, this.document, document);
      if (!move) this.clearSelection();
      else {
        const { from, to } = this.selection;
        const forward = from.offset <= to.offset;
        const next = { from: move(from, forward), to: move(to, !forward) };
        const start = forward ? next.from.offset : next.to.offset;
        const end = forward ? next.to.offset : next.from.offset;
        if (end < start || document.slice(start, end) !== original) this.clearSelection();
        else { this.selection = next; this.part = undefined; }
      }
    }
    if (document !== this.document || this.wrapped?.width !== width) {
      this.wrapped = { width, lines: wrap(document, Math.max(1, width)) };
    }
    this.document = document;
    this.documentId = this.taskId;
    const lines = this.wrapped!.lines;
    this.total = lines.length;
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, lines.length - height)));
    this.visible = lines.slice(this.offset, this.offset + height);
    return this.visible.map(row => row.text);
  }
  bar(height: number) { return scrollbar(height, { total: this.total, top: this.offset, bottom: Math.max(0, this.total - height) }); }
  pointer(event: Pointer, tasks: TaskSnapshot[], width: number, height: number): void {
    this.rows(tasks, width - 5, height); // Reflow before hit testing after resize.
    if (event.release) { this.drag = undefined; this.selecting = false; return; }
    const row = event.y - 4;
    if (!this.taskId && !event.release && event.button === 0 && row >= 0 && row < height) {
      const first = Math.max(0, this.selected - height + 1);
      this.selected = Math.min(tasks.length - 1, first + row);
      this.taskId = tasks[this.selected]?.taskId;
      return;
    }
    const button = event.button & ~28;
    const bar = this.bar(height);
    if (button === 32 && this.drag !== undefined && bar?.travel) {
      const fraction = Math.max(0, Math.min(1, (row - this.drag) / bar.travel));
      this.offset = Math.round(fraction * Math.max(0, this.total - height));
    } else if (row >= 0 && row < height && event.x >= 1 && event.x < width) {
      if (button === 64 || button === 65) this.offset += button === 64 ? -3 : 3;
      else if (button === 0 && event.x === width - 2 && bar) {
        if (row >= bar.start && row < bar.start + bar.size) this.drag = row - bar.start;
        else this.offset += (row < bar.start ? -1 : 1) * Math.max(1, height - 1);
      } else if (this.taskId && event.x >= 2 && event.x < width - 2 && (button === 0 || (button === 32 && this.selecting))) {
        const line = this.visible[row];
        if (button === 0) this.clearSelection();
        if (line) {
          const point = pointAt({ ...line, id: this.taskId }, event.x - 2);
          if (button === 0) { this.selection = { from: point, to: point }; this.selecting = true; }
          else if (this.selection) { this.selection.to = point; this.part = undefined; }
        }
      }
    }
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, this.total - height)));
  }

}
