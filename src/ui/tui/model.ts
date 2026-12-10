import { diffChars } from 'diff';
import { projectMarkdown, type MarkdownSpan } from './markdown.js';
import termkit from 'terminal-kit';

const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export const glyphs = (text: string) => [...segments.segment(text)].map(part => part.segment);
export const cleanText = (text: string) => text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
export const widthOf = (text: string) => termkit.stringWidth(text);
export const clip = (text: string, width: number) => termkit.truncateString(text, width);

export function wrap(text: string, width: number) {
  const lines: { text: string; offset: number }[] = [];
  let row = '', cells = 0, offset = 0, start = 0;
  for (const { segment: glyph } of segments.segment(text)) {
    const size = glyph.length === 1 && glyph.charCodeAt(0) >= 32 && glyph.charCodeAt(0) < 127 ? 1 : widthOf(glyph);
    if (glyph === '\n' || (cells && cells + size > width)) {
      lines.push({ text: row, offset: start });
      row = ''; cells = 0;
      start = offset + (glyph === '\n' ? glyph.length : 0);
    }
    if (glyph !== '\n') { row += glyph; cells += size; }
    offset += glyph.length;
  }
  lines.push({ text: row, offset: start });
  return lines;
}

export type Tone = 'user' | 'agent' | 'system' | 'activity' | 'reasoning';
type LayoutLine = { text: string; offset: number; positions?: number[]; spans?: MarkdownSpan[] };

type LayoutCache = { width: number; source?: string; lines: LayoutLine[]; projection?: ReturnType<typeof projectMarkdown> };

function markdownRows(projection: ReturnType<typeof projectMarkdown>, width: number, previous?: LayoutCache): LayoutLine[] {
  const { text, spans, tables } = projection;
  // Reuse only rows preceding a proven identical hard-line boundary; the
  // lexer still sees the entire document, including late link definitions.
  {
    let start = 0, reuse = 0;
    const old = previous?.projection;
    const tableEnd = tables.at(-1)?.at(-1)?.at(-1)?.end ?? 0;
    const sameTables = !tables.length ? !old?.tables.length : !!old && JSON.stringify(old.tables) === JSON.stringify(tables);
    if (old && sameTables && previous.width === width) {
      let equal = 0;
      while (equal < old.text.length && old.text[equal] === text[equal]) equal++;
      for (let i = 0; i < Math.max(old.spans.length, spans.length); i++) {
        const a = old.spans[i], b = spans[i];
        if (a?.start !== b?.start || a?.end !== b?.end || a?.style.bold !== b?.style.bold || a?.style.italic !== b?.style.italic || a?.style.role !== b?.style.role || a?.style.code !== b?.style.code || a?.style.dim !== b?.style.dim) {
          equal = Math.min(equal, a?.start ?? Infinity, b?.start ?? Infinity);
          break;
        }
      }
      start = equal ? text.lastIndexOf('\n', equal - 1) + 1 : 0;
      if (start <= tableEnd) start = 0;
      while (reuse < previous.lines.length && previous.lines[reuse].offset < start) reuse++;
    }
    if (!tables.length || reuse) {
      let spanIndex = 0;
      while (spanIndex < spans.length && spans[spanIndex].end <= start) spanIndex++;
      const tail = wrap(text.slice(start), width).map(line => {
        const offset = line.offset + start, end = offset + line.text.length;
        while (spanIndex < spans.length && spans[spanIndex].end <= offset) spanIndex++;
        const styles: MarkdownSpan[] = [];
        for (let i = spanIndex; i < spans.length && spans[i].start < end; i++) {
          const span = spans[i];
          styles.push({ start: Math.max(0, span.start - offset), end: Math.min(end, span.end) - offset, style: span.style });
        }
        const positions = tables.length ? Array.from({ length: line.text.length + 1 }, (_, index) => offset + index) : undefined;
        return positions ? { text: line.text, offset, spans: styles, positions } : { text: line.text, offset, spans: styles };
      });
      return reuse ? [...previous!.lines.slice(0, reuse), ...tail] : tail;
    }
  }
  const edits: { start: number; end: number; value: string }[] = [];
  for (const table of tables) {
    const widths = table[0].map(() => 0);
    for (const row of table) row.forEach(({ start, end }, column) => {
      widths[column] = Math.max(widths[column], widthOf(text.slice(start, end)));
    });
    const fits = widths.reduce((sum, size) => sum + size, 3 * (widths.length - 1)) <= width;
    for (const [index, row] of table.entries()) {
      if (!fits && index) {
        const start = row[0].start;
        edits.push({ start: start - 1, end: start, value: '\n\n' });
      }
      row.slice(0, -1).forEach(({ start, end }, column) => {
        if (fits) {
          const pad = widths[column] - widthOf(text.slice(start, end));
          if (pad) edits.push({ start: end, end, value: ' '.repeat(pad) });
        } else edits.push({ start: end, end: row[column + 1].start, value: '\n' });
      });
    }
  }
  // These boundaries map terminal-only padding and line breaks back to copy text.
  const positions = [0];
  let rendered = '', offset = 0;
  const copy = (end: number) => {
    rendered += text.slice(offset, end);
    for (; offset < end; ) positions.push(++offset);
  };
  for (const edit of edits) {
    copy(edit.start);
    rendered += edit.value;
    for (let i = 1; i <= edit.value.length; i++) positions.push(i === edit.value.length ? edit.end : edit.start);
    offset = edit.end;
  }
  copy(text.length);
  let spanIndex = 0;
  return wrap(rendered, width).map(row => {
    const points = positions.slice(row.offset, row.offset + row.text.length + 1);
    const start = points[0], end = points[points.length - 1];
    while (spanIndex < spans.length && spans[spanIndex].end <= start) spanIndex++;
    const styles: MarkdownSpan[] = [];
    for (let i = spanIndex; i < spans.length && spans[i].start < end; i++) {
      const span = spans[i];
      const left = points.findIndex(point => point >= span.start);
      const right = points.findIndex(point => point >= span.end);
      styles.push({ start: left, end: right < 0 ? row.text.length : right, style: span.style });
    }
    return { text: row.text, offset: start, positions: points, spans: styles };
  });
}

type Block = { result?: string; turn?: string; raw: string; id: string; label: string; text: string; tone?: Tone; active?: boolean; expanded?: boolean; revision?: number; projection?: ReturnType<typeof projectMarkdown>; cache?: LayoutCache };
export type ViewRow = { id: string; offset: number; text: string; heading?: boolean; tone?: Tone; spacer?: boolean; spans?: MarkdownSpan[]; positions?: number[] };

export type TextPoint = { id: string; offset: number };
export type Selection = { from: TextPoint; to: TextPoint };

export function pointAt(row: ViewRow, column: number): TextPoint {
  let offset = row.offset;
  for (const glyph of glyphs(row.text)) {
    const size = widthOf(glyph);
    if (column < size / 2) break;
    column -= size;
    offset += glyph.length;
  }
  return { id: row.id, offset: row.positions?.[offset - row.offset] ?? offset };
}

export function selectionParts(blocks: {id: string; expanded?: boolean}[], { from, to }: Selection, display: (id: string) => string) {
  let a = blocks.findIndex(block => block.id === from.id);
  let b = blocks.findIndex(block => block.id === to.id);
  if (a < 0 || b < 0) return [];
  if (a > b || (a === b && from.offset > to.offset)) {
    [a, b] = [b, a];
    [from, to] = [to, from];
  }
  return blocks.slice(a, b + 1).flatMap((block, index) => {
    if (block.expanded === false) return [];
    const text = display(block.id);
    const start = index === 0 ? Math.max(0, from.offset) : 0;
    const end = index === b - a ? to.offset : text.length;
    return [{ id: block.id, start, end, text: text.slice(start, end) }];
  });
}

export function selectionHighlight(row: Pick<ViewRow, 'text' | 'offset' | 'positions'>, part?: {start: number; end: number}) {
  if (!part) return;
  const at = (offset: number) => {
    if (!row.positions) return Math.max(0, Math.min(row.text.length, offset - row.offset));
    const found = row.positions.findIndex(point => point >= offset);
    return found < 0 ? row.text.length : found;
  };
  const start = at(part.start), end = at(part.end);
  if (end > start) return { before: row.text.slice(0, start), text: row.text.slice(start, end) };
}

export function selectionOffsetMapping(id: string, before: string, after: string) {
  if (after.startsWith(before)) return (point: TextPoint) => point;
  const changes = diffChars(before, after, { timeout: 8, maxEditLength: 2048 });
  if (!changes) return;
  return (point: TextPoint, right: boolean): TextPoint => {
    if (point.id !== id || point.offset < 0 || point.offset === Number.MAX_SAFE_INTEGER) return point;
    let source = 0, target = 0;
    for (const change of changes) {
      const length = change.value.length;
      if (change.added) {
        if (point.offset === source && !right) break;
        target += length;
        continue;
      }
      if (point.offset < source + length) {
        if (!change.removed) target += point.offset - source;
        break;
      }
      source += length;
      if (!change.removed) target += length;
    }
    return { id, offset: target };
  };
}

export class Timeline {
  private blocks = new Map<string, Block>();
  private next = 0;
  private anchor?: TextPoint;
  selection?: Selection;
  unread = false;
  unreadCount = 0;

  append(label: string, text: string, tone: Tone = 'system') { this.update(`line:${++this.next}`, { label, text, tone }); }

  accepts(id: string, revision: number) {
    const previous = this.blocks.get(id);
    return previous?.revision === undefined || (!!previous.active && previous.revision < revision);
  }

  update(id: string, block: Omit<Block, 'id' | 'cache' | 'raw' | 'projection'>, display = block.text) {
    const old = this.blocks.get(id);
    if (old?.revision !== undefined && block.revision !== undefined && block.revision <= old.revision) return false;
    const next: Block = { id, ...block, cache: old?.cache, projection: old?.text === cleanText(display) && old.tone === block.tone && old.result === block.result ? old.projection : undefined, raw: block.text, text: cleanText(display), label: cleanText(block.label).replaceAll('\n', ' '), expanded: old?.expanded ?? block.expanded };
    if (old && (old.text !== next.text || old.result !== next.result)) this.relocate(id, old, next);
    this.blocks.set(id, next);
    if (this.anchor) { this.unread = true; this.unreadCount++; }
    if (this.blocks.size > 500) {
      const oldest = [...this.blocks.values()].find(item => !item.active);
      if (oldest) this.blocks.delete(oldest.id);
    }
    return true;
  }

  reveal(id: string, display: string) {
    const block = this.blocks.get(id);
    if (!block?.active) return;
    const text = cleanText(display);
    if (text === block.text) return;
    const next = { ...block, text, projection: undefined };
    this.relocate(id, block, next);
    this.blocks.set(id, next);
    if (this.anchor) { this.unread = true; this.unreadCount++; }
  }

  activity(id: string, label: string, detail: string, result?: string) {
    const previous = this.blocks.get(id)?.text ?? '';
    const text = detail ? [previous, detail].filter(Boolean).join('\n').slice(-12000) : previous;
    this.update(id, { label, text, result: result ?? this.blocks.get(id)?.result, expanded: false, tone: 'activity' });
  }

  private relocate(id: string, old: Block, next: Block) {
    const anchor = this.anchor?.id === id ? this.anchor : undefined;
    const selection = this.selection;
    if (!anchor && selection?.from.id !== id && selection?.to.id !== id) return;
    const before = this.display(old), after = this.display(next);
    if (after.startsWith(before)) return;
    const mapping = selectionOffsetMapping(id, before, after);
    const move = mapping ?? ((point: TextPoint) => point.id === id ? { id, offset: 0 } : point);
    if (anchor) this.anchor = move(anchor, true);
    if (selection) {
      if (!mapping) { this.selection = undefined; return; }
      const ids = this.orderedBlocks().map(block => block.id);
      const forward = selection.from.id === selection.to.id
        ? selection.from.offset <= selection.to.offset
        : ids.indexOf(selection.from.id) < ids.indexOf(selection.to.id);
      const from = move(selection.from, forward), to = move(selection.to, !forward);
      if (from.id === to.id && (forward ? from.offset > to.offset : from.offset < to.offset)) this.selection = undefined;
      else this.selection = { from, to };
    }
  }

  private display(block: Block) {
    if (block.projection) return block.projection.text;
    if (block.result) {
      const prefix = block.text ? block.text + '\n\n' : '';
      const result = projectMarkdown(cleanText(block.result));
      const shift = ({ start, end }: { start: number; end: number }) => ({ start: start + prefix.length, end: end + prefix.length });
      return (block.projection ??= {
        text: prefix + result.text,
        spans: result.spans.map(span => ({ ...span, ...shift(span) })),
        tables: result.tables.map(table => table.map(row => row.map(shift))),
      }).text;
    }
    return block.tone === 'agent' || block.tone === 'reasoning' ? (block.projection ??= projectMarkdown(block.text)).text : block.text;
  }

  private orderedBlocks() {
    const groups = new Map<string, Block[]>();
    const order: Block[][] = [];
    for (const block of this.blocks.values()) {
      let group = block.turn && groups.get(block.turn) || undefined;
      if (!group) {
        group = [];
        order.push(group);
        if (block.turn) groups.set(block.turn, group);
      }
      group.push(block);
    }
    return order.flatMap(group => [...group.filter(block => block.tone === 'reasoning'), ...group.filter(block => block.tone !== 'reasoning')]);
  }

  private rows(width: number): ViewRow[] {
    const blocks = this.orderedBlocks();
    const replies = new Map(blocks.filter(block => block.turn && block.tone === 'agent').map(block => [block.turn, block]));
    return blocks.flatMap((block, index) => {
      const turnHeader: ViewRow[] = block.turn && blocks[index - 1]?.turn !== block.turn
        ? [{ id: `turn:${block.turn}`, offset: -1, text: replies.get(block.turn)?.label ?? 'Furiosa · 回复中', heading: true, tone: 'agent' }]
        : [];

      const heading = { id: block.id, offset: -1, text: `${block.expanded === undefined ? '' : block.expanded ? '▾ ' : '▸ '}${block.label}`, heading: true, tone: block.tone };
      if (block.expanded === false) return [...turnHeader, heading];
      const text = this.display(block);
      if (block.cache?.width !== width || block.cache.projection !== block.projection || !block.projection && block.cache.source !== text) {
        block.cache = { width, source: block.projection ? undefined : text, projection: block.projection, lines: block.projection ? markdownRows(block.projection, width, block.cache) : wrap(text, width) };
      }
      return [...turnHeader, ...(block.turn && block.tone === 'agent' ? [] : [heading]), ...block.cache.lines.map(line => ({ ...line, id: block.id, tone: block.tone })), { id: block.id, offset: Number.MAX_SAFE_INTEGER, text: '', spacer: true }];
    });
  }

  private top(rows: ViewRow[], height: number) {
    if (!this.anchor) return Math.max(0, rows.length - height);
    const { id, offset } = this.anchor;
    const first = rows.findIndex(row => row.id === id);
    if (first < 0) return 0;
    let index = first;
    while (rows[index + 1]?.id === id && rows[index + 1].offset <= offset) index++;
    return index;
  }

  viewport(width: number, height: number) {
    const rows = this.rows(width);
    const bottom = Math.max(0, rows.length - height);
    const top = Math.min(bottom, this.top(rows, height));
    return { rows: rows.slice(top, top + height), top, bottom, total: rows.length };
  }

  visible(width: number, height: number) { return this.viewport(width, height).rows; }

  seek(width: number, height: number, target: number) {
    const rows = this.rows(width);
    const bottom = Math.max(0, rows.length - height);
    if (target >= bottom) this.latest();
    else {
      const { id, offset } = rows[Math.max(0, target)];
      this.anchor = { id, offset };
    }
  }

  scroll(width: number, height: number, distance: number) {
    this.seek(width, height, this.viewport(width, height).top + distance);
  }

  replies() {
    return [...this.blocks.values()].reverse().filter(block => block.tone === 'agent' && !block.active && block.raw.trim());
  }

  replyText(id: string) {
    const block = this.blocks.get(id);
    return block?.tone === 'agent' && !block.active ? block.raw : undefined;
  }

  selectionParts(selection: Selection) {
    return selectionParts(this.orderedBlocks(), selection, id => this.display(this.blocks.get(id)!));
  }

  toggleActivity(id: string) {
    const block = this.blocks.get(id);
    if (block?.expanded === undefined) return false;
    block.expanded = !block.expanded;
    return true;
  }

  toggleLatestActivity() {
    const card = [...this.blocks.values()].reverse().find(block => block.expanded !== undefined);
    if (card) card.expanded = !card.expanded;
  }

  latest() { this.anchor = undefined; this.unread = false; this.unreadCount = 0; }
}

export function scrollbar(height: number, view: { total: number; top: number; bottom: number }) {
  if (!view.bottom || height <= 0) return;
  const size = Math.max(1, Math.floor(height * height / view.total));
  const travel = height - size;
  return { size, travel, start: Math.round(view.top / view.bottom * travel) };
}
