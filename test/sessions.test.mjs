import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { localSessions } from '../dist/core/sessions.js';

test('resume lists local bindings and explicitly marked legacy binding', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rig-sessions-'));
  const uid = '12345678-1234-1234-1234-123456789abc';
  try {
    for (const [file, updatedAt] of [['session-local.json', '2026-01-01'], [`session-${uid}.json`, '2026-12-08'], [`session-${'a'.repeat(64)}.json`, '2026-12-09'], ['session.json', '2026-12-10']]) {
      await writeFile(join(dir, file), JSON.stringify({ id: file, provider: 'codex', updatedAt }));
    }
    assert.deepEqual((await localSessions(dir)).map(row => row.uid), [uid, 'local', 'legacy']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
