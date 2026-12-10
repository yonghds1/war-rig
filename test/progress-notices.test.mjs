import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { progressNotices } from '../dist/host/progress-notices.js';

test('fast operations only send terminal results; offline results retry on ready', async () => {
  const messages = [];
  let online = false;
  const notices = progressNotices(async text => { if (!online) return false; messages.push(text); return true; }, 5, 10);
  try {
    notices.update('a', 'checking');
    notices.update('a', 'ready', true);
    await delay(15);
    online = true;
    notices.ready();
    await delay(15);
    assert.deepEqual(messages, ['ready']);
  } finally { notices.close(); }
});

test('latest progress is sent and terminal waits for in-flight progress', async () => {
  const messages = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const notices = progressNotices(async text => { messages.push(text); if (text === 'building') await pending; return true; }, 5, 10);
  try {
    notices.update('a', 'checking');
    notices.update('a', 'building');
    await delay(20);
    notices.update('a', 'validating');
    notices.update('a', 'ready', true);
    assert.deepEqual(messages, ['building']);
    release();
    await delay(20);
    assert.deepEqual(messages, ['building', 'ready']);
  } finally { release(); notices.close(); }
});
