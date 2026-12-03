import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';

export async function bridge(path: string) {
  const { url, token } = JSON.parse(await readFile(path, 'utf8')) as { url: string; token: string };
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.id === undefined) continue;
    const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: line });
    if (!response.ok) throw new Error('Rig MCP endpoint unavailable');
    console.log(await response.text());
  }
}
