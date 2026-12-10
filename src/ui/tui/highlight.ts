import type { StyleRole } from './theme.js';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import python from 'highlight.js/lib/languages/python';
import typescript from 'highlight.js/lib/languages/typescript';
import yaml from 'highlight.js/lib/languages/yaml';

for (const [name, grammar] of Object.entries({ bash, javascript, json, python, typescript, yaml })) {
  hljs.registerLanguage(name, grammar);
}

const roles = new Map<string, StyleRole>([
  ...(['keyword', 'literal', 'built_in', 'string', 'number', 'comment', 'meta', 'attr'] as const).map(role => [role, role] as const),
  ['title', 'titleSyntax'],
]);
type Range = { start: number; end: number; role: StyleRole };
const cache = new Map<string, Range[]>();

export function codeStyles(text: string, language: string): Range[] {
  if (!language || text.length > 12_000 || !hljs.getLanguage(language)) return [];
  const key = `${language}\0${text}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const ranges: Range[] = [];
  try {
    const { value } = hljs.highlight(text, { language, ignoreIllegals: true });
    const stack: (StyleRole | undefined)[] = [];
    let offset = 0;
    // Read only generated span boundaries. Never draw the generated HTML.
    for (const token of value.matchAll(/<span class="hljs-([\w-]+)[^"]*">|<\/span>|[^<]+|</g)) {
      if (token[1]) stack.push(roles.get(token[1]) ?? stack.at(-1));
      else if (token[0] === '</span>') stack.pop();
      else {
        const decoded = token[0].replace(/&(amp|lt|gt|quot|#x27);/g, entity => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#x27;': "'" })[entity] ?? entity);
        const end = offset + decoded.length;
        if (text.slice(offset, end) !== decoded) return [];
        const role = stack.at(-1);
        if (role) ranges.push({ start: offset, end, role });
        offset = end;
      }
    }
    if (offset !== text.length || stack.length) return [];
  } catch { return []; }
  if (cache.size >= 32) cache.delete(cache.keys().next().value!);
  cache.set(key, ranges);
  return ranges;
}
