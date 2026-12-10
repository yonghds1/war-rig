import { emitKeypressEvents, type Key } from 'node:readline';
import { PassThrough } from 'node:stream';

const start = '\x1b[200~';
const end = '\x1b[201~';

// Keep paste delimiters out of readline, including when split across reads.
export type Pointer = { button: number; x: number; y: number; release: boolean };
const mouse = /\x1b\[<(\d+);(\d+);(\d+)([Mm])|\x1b\[(99|118);6u|\x1b\[27;6;(99|118)~/g;
const mousePrefix = /^\x1b\[<(?:\d+(?:;\d*(?:;\d*)?)?)?$/;

export function terminalInput(keypress: (text: string, key: Key) => void, paste: (text: string) => void, pointer?: (event: Pointer) => void) {
  const keys = new PassThrough();
  emitKeypressEvents(keys);
  keys.on('keypress', keypress);
  const writeKeys = (text: string) => {
    let offset = 0;
    for (const match of text.matchAll(mouse)) {
      const index = match.index!;
      if (index > offset) keys.write(text.slice(offset, index));
      if (match[5] || match[6]) keypress('', { name: (match[5] ?? match[6]) === '99' ? 'c' : 'v', ctrl: true, shift: true, sequence: match[0] });
      else pointer?.({ button: Number(match[1]), x: Number(match[2]) - 1, y: Number(match[3]) - 1, release: match[4] === 'm' });
      offset = index + match[0].length;
    }
    if (offset < text.length) keys.write(text.slice(offset));
  };
  let pending = '';
  let inPaste = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const data = (chunk: string) => {
    clearTimeout(timer);
    pending += chunk;
    while (pending) {
      const marker = inPaste ? end : start;
      const index = pending.indexOf(marker);
      if (index >= 0) {
        const text = pending.slice(0, index);
        pending = pending.slice(index + marker.length);
        if (inPaste) paste(text);
        else if (text) writeKeys(text);
        inPaste = !inPaste;
        continue;
      }
      if (inPaste) {
        if (pending.length > 1_000_000) pending = pending.slice(-1_000_000);
        break;
      }
      let suffix = Math.min(pending.length, marker.length - 1);
      while (suffix && !marker.startsWith(pending.slice(-suffix))) suffix--;
      const escape = pending.lastIndexOf('\x1b');
      if (escape >= 0 && pending.length - escape <= 48 && (mousePrefix.test(pending.slice(escape)) || ['\x1b[99;6u', '\x1b[118;6u', '\x1b[27;6;99~', '\x1b[27;6;118~'].some(key => key.startsWith(pending.slice(escape)) && key !== pending.slice(escape)))) suffix = pending.length - escape;
      const text = pending.slice(0, pending.length - suffix);
      pending = suffix ? pending.slice(-suffix) : '';
      if (text) writeKeys(text);
      if (pending === '\x1b') timer = setTimeout(() => {
        pending = '';
        // readline waits for another byte after a bare Esc; we already disambiguated it.
        keypress('\x1b', { name: 'escape', sequence: '\x1b' });
      }, 25);
      break;
    }
  };
  return { data, close: () => { clearTimeout(timer); keys.destroy(); } };
}
