/** Host-side policy only. An allowed result must still be enforced by the launcher. */
export type SourceAccessPolicy = {
  localOperator?: string;
  bindings?: { channelId: string; sender: string; operator: string }[];
  grants?: { operator: string; workspace: string; roots: string[] }[];
};

export type SourceAccessOrigin =
  | { kind: 'local' }
  | { kind: 'channel'; channelId: string; authenticatedSender?: string; privateAudience: boolean };

export function sourceAccessRoots(policy: SourceAccessPolicy | undefined, origin: SourceAccessOrigin, workspace: string): string[] {
  if (!policy) return [];
  let operator: string | undefined;
  if (origin.kind === 'local') operator = policy.localOperator;
  else if (origin.privateAudience && origin.authenticatedSender) {
    const bindings = policy.bindings?.filter(binding => binding.channelId === origin.channelId && binding.sender === origin.authenticatedSender);
    if (bindings?.length === 1) operator = bindings[0].operator;
  }
  if (!operator) return [];
  return [...new Set(policy.grants?.filter(grant => grant.operator === operator && grant.workspace === workspace).flatMap(grant => grant.roots))];
}

import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';

export async function readAuthorizedSource(roots: string[], path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error('请指定绝对文件路径');
  const contains = (root: string, target: string) => {
    const rel = relative(root, target);
    return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
  };
  const allowed = await Promise.all(roots.map(root => isAbsolute(root) ? realpath(root).catch(() => '') : ''));
  if (!allowed.some(root => root && root !== sep)) throw new Error('没有可用的授权目录');
  const target = await realpath(path).catch(() => '');
  if (!target || !allowed.some(root => root && root !== sep && contains(root, target))) throw new Error('文件不在授权范围内或不可用');
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    // Revalidate the opened object, not just the path, against directory swaps.
    const opened = await realpath(`/proc/self/fd/${file.fd}`);
    if (opened !== target || !(await file.stat()).isFile()) throw new Error('仅支持授权目录中的普通文件');
    const buffer = Buffer.alloc(65537);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 65536 || buffer.subarray(0, bytesRead).includes(0)) throw new Error('仅支持不超过 64 KiB 的文本文件');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
  } finally { await file.close(); }
}
