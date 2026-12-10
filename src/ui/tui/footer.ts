import { agentDisplayName } from '../../agents/identity.js';
import { homedir } from 'node:os';
import { cleanText, clip, glyphs, widthOf } from './model.js';

// Presentation only: model resolution and workspace identity belong to the host.
export function statusFooter(agent: string, model: string | undefined, directory: string | undefined, width: number): string {
  width = Math.max(0, width);
  const identity = cleanText(`${agentDisplayName(agent)} ${model || 'CLI 默认模型'}`).replaceAll('\n', ' ');
  if (!directory) return clip(identity, width);
  const home = homedir();
  const path = cleanText(directory === home ? '~' : directory.startsWith(`${home}/`) ? `~${directory.slice(home.length)}` : directory).replaceAll('\n', ' ');
  const budget = Math.max(0, width - Math.min(widthOf(identity), Math.floor(width * .6)) - 3);
  const label = clip(identity, Math.max(0, width - budget - 3));
  if (!budget) return clip(identity, width);
  let suffix = '';
  if (widthOf(path) <= budget) suffix = path;
  else {
    for (const glyph of glyphs(path).reverse()) {
      if (widthOf(glyph + suffix) > budget - 1) break;
      suffix = glyph + suffix;
    }
    suffix = `…${suffix}`;
  }
  return clip(`${label}   ${suffix}`, width);
}
