import test from 'node:test';
import assert from 'node:assert/strict';
import { UnavailableReasoningCircuit } from '../dist/agents/output-circuit.js';
import { taskEndReason } from '../dist/runtime/task-deadline.js';

test('unavailable reasoning circuit matches split placeholders and resets on ordinary text', () => {
  const circuit = new UnavailableReasoningCircuit();
  const marker = '<thinking>[reasoning unavailable]</thinking>';
  assert.equal(circuit.push(marker.slice(0, 12)), false);
  assert.equal(circuit.push(marker.slice(12)), false);
  assert.equal(circuit.push(marker), false);
  assert.equal(circuit.push(' ordinary ' + marker), false);
  assert.equal(circuit.push(marker), false);
  assert.equal(circuit.push(marker), true);
});

test('ordinary output and explicit reset prevent a placeholder streak', () => {
  const circuit = new UnavailableReasoningCircuit();
  const marker = '<thinking>[reasoning unavailable]</thinking>';
  assert.equal(circuit.push(`${marker}${marker}`), false);
  assert.equal(circuit.push('analysis continues'), false);
  assert.equal(circuit.push(marker), false);
  circuit.reset();
  assert.equal(circuit.push(marker), false);
  assert.equal(circuit.push(marker), false);
});

test('output circuit cancellation has its own terminal classification', () => {
  const controller = new AbortController();
  controller.abort(new Error('Repeated unavailable reasoning placeholder'));
  assert.equal(taskEndReason(controller.signal), 'output_blocked');
});
