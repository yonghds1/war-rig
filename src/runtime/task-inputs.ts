import type { Execution } from './types.js';

export function claimTaskInputs(task: Execution) {
  const inputs = (task.inputs ?? []).filter(input => input.state === 'queued');
  for (const input of inputs) input.state = 'delivering';
  return inputs;
}
export function settleTaskInputs(task: Execution, ids: string[], state: 'processed' | 'queued' | 'unprocessed') {
  for (const input of task.inputs ?? []) if (ids.includes(input.id) && input.state === 'delivering') input.state = state;
}
