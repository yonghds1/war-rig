import type { StyleRole } from './theme.js';
import { codeStyles } from './highlight.js';
import { Lexer, type Token, type Tokens } from 'marked';

export type MarkdownStyle = { bold?: boolean; italic?: boolean; role?: StyleRole; code?: boolean; dim?: boolean };
export type MarkdownSpan = { start: number; end: number; style: MarkdownStyle };

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };
const decode = (text: string) => text.replace(/&(amp|lt|gt|quot|apos|#39);/g, (match, key: string) => entities[key] ?? match);

/** Produce selectable plain text and separate terminal styling, never HTML or ANSI. */
export function projectMarkdown(source: string) {
  let text = '';
  const spans: MarkdownSpan[] = [];
  const tables: { start: number; end: number }[][][] = [];
  const add = (value: string, style: MarkdownStyle) => {
    if (value && Object.keys(style).length) spans.push({ start: text.length, end: text.length + value.length, style });
    text += value;
  };
  const inline = (tokens: Token[], style: MarkdownStyle) => {
    for (const token of tokens) {
      switch (token.type) {
        case 'strong': inline((token as Tokens.Strong).tokens, { ...style, bold: true }); break;
        case 'em': inline((token as Tokens.Em).tokens, { ...style, italic: true }); break;
        case 'codespan': add((token as Tokens.Codespan).text, { ...style, role: 'inlineCode' }); break;
        case 'link': inline((token as Tokens.Link).tokens, { ...style, role: 'link' }); break;
        case 'image': add(decode((token as Tokens.Image).text), style); break;
        case 'del': inline((token as Tokens.Del).tokens, { ...style, dim: true }); break;
        case 'br': add('\n', style); break;
        default: add(token.type === 'text' || token.type === 'escape' ? decode((token as Tokens.Text).text) : token.raw, style);
      }
    }
  };
  const blocks = (tokens: Token[], style: MarkdownStyle = {}) => {
    for (const token of tokens) {
      if (token.type === 'space') continue;
      if (text && !text.endsWith('\n')) add('\n', {});
      switch (token.type) {
        case 'heading': {
          const heading = token as Tokens.Heading;
          inline(heading.tokens, { ...style, role: heading.depth === 1 ? 'heading1' : heading.depth === 2 ? 'heading2' : 'headingLower' });
          break;
        }
        case 'paragraph': inline((token as Tokens.Paragraph).tokens, style); break;
        case 'text': {
          const item = token as Tokens.Text;
          if (item.tokens) inline(item.tokens, style);
          else add(decode(item.text), style);
          break;
        }
        case 'blockquote': blocks((token as Tokens.Blockquote).tokens, { ...style, role: 'quote' }); break;
        case 'list': {
          const list = token as Tokens.List;
          for (const [index, item] of list.items.entries()) {
            if (index) add('\n', {});
            add(`${list.ordered ? `${Number(list.start) + index}.` : '•'} `, { dim: true });
            const [first, ...rest] = item.tokens;
            if (first && (first.type === 'text' || first.type === 'paragraph')) {
              const value = first as Tokens.Text;
              if (value.tokens) inline(value.tokens, style);
              else add(decode(value.text), style);
              blocks(rest, style);
            } else blocks(item.tokens, style);
          }
          break;
        }
        case 'code': {
          const code = token as Tokens.Code;
          const language = code.lang?.split(/\s+/)[0] ?? '';
          if (language) add(`${language}\n`, { role: 'codeLabel', code: true });
          let offset = 0;
          for (const { start, end, role } of codeStyles(code.text, language.toLowerCase())) {
            add(code.text.slice(offset, start), { code: true });
            add(code.text.slice(start, end), { role, code: true });
            offset = end;
          }
          add(code.text.slice(offset), { code: true });
          break;
        }
        case 'table': {
          const table = token as Tokens.Table;
          const cells: typeof tables[number] = [];
          tables.push(cells);
          for (const [index, row] of [table.header, ...table.rows].entries()) {
            if (index) add('\n', {});
            const positions: typeof cells[number] = [];
            cells.push(positions);
            for (const [column, cell] of row.entries()) {
              if (column) add(' │ ', { dim: true });
              const start = text.length;
              inline(cell.tokens, index ? style : { ...style, bold: true });
              positions.push({ start, end: text.length });
            }
          }
          break;
        }
        case 'hr': add('────', { dim: true }); break;
        default: add(token.raw, style);
      }
      if (!text.endsWith('\n')) add('\n', {});
      if (token.type !== 'text') add('\n', {});
    }
  };
  blocks(Lexer.lex(source, { gfm: true }));
  return { text: text.replace(/\n+$/, ''), spans, tables };
}
