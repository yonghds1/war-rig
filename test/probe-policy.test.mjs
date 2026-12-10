import test from 'node:test';
import assert from 'node:assert/strict';
import { modelProbeFailure, probeBudgetSeconds, recentProbe } from '../dist/sandbox/probe-policy.js';

test('auth takes precedence over timeout and probe budget is bounded', () => {
  assert.equal(modelProbeFailure('HTTP 401 Unauthorized', true), 'auth');
  assert.equal(modelProbeFailure('aborted', true), 'timeout');
  assert.equal(modelProbeFailure('other error', false), 'other');
  assert.equal(probeBudgetSeconds(undefined), 60);
  assert.equal(probeBudgetSeconds(120), 120);
  assert.equal(probeBudgetSeconds(900), 300);
});

test('only recent, non-future verified timestamps qualify', () => {
  const now = 1_000_000;
  assert.equal(recentProbe(undefined, now), false);
  assert.equal(recentProbe(now + 1, now), false);
  assert.equal(recentProbe(now - 900_000, now), false);
  assert.equal(recentProbe(now - 899_999, now), true);
});
