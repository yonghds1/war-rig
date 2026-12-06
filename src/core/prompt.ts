import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

export async function prompt(label: string, hidden = false): Promise<string> {
  const output = hidden ? new Writable({ write(_chunk, _encoding, done) { done(); } }) : process.stdout;
  const terminal = createInterface({ input: process.stdin, output, terminal: true });
  const signal = new AbortController();
  terminal.once('close', () => signal.abort());
  terminal.once('SIGINT', () => terminal.close());
  if (hidden) process.stdout.write(label);
  try { return (await terminal.question(hidden ? '' : label, { signal: signal.signal })).trim(); }
  catch (error) {
    if (!signal.signal.aborted) throw error;
    return '';
  } finally {
    terminal.close();
    if (hidden) process.stdout.write('\n');
  }
}
