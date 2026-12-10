import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Provider } from '../agents/runtime.js';
import { read } from './config.js';
import { validateModelName } from './roles.js';
import { validSession } from './sessions.js';

export type LocalModelPreference = { provider: Provider; model: string | null; uid: string };
const filename = 'local-model-preference.json';

export async function readLocalModelPreference(dir: string): Promise<LocalModelPreference | undefined> {
  const value = await read<Partial<LocalModelPreference> | null>(join(dir, filename), null);
  if (!value || (value.provider !== 'codex' && value.provider !== 'claude') || typeof value.uid !== 'string' || !validSession(value.uid)) return;
  if (value.model !== null && typeof value.model !== 'string') return;
  const model = value.model === null ? null : validateModelName(value.model);
  return { provider: value.provider, uid: value.uid, model };
}

// Small synchronous commit: no turn can start between saving and applying the choice.
export function saveLocalModelPreference(dir: string, preference: LocalModelPreference | null) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, randomUUID());
  try {
    writeFileSync(tmp, JSON.stringify(preference) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(tmp, join(dir, filename));
  } finally { rmSync(tmp, { force: true }); }
}
