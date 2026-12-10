import type { IncomingAttachment } from '../core/attachments.js';
export type InputRecord = { id: string; workspace: string; text: string; attachments: IncomingAttachment[]; unavailable?: boolean };
export class InputHistory {
  private records: InputRecord[] = [];
  add(record: InputRecord) {
    this.records.push({ ...record, attachments: record.attachments.map(a => ({ ...a, ...(a.data ? { data: Buffer.from(a.data) } : {}) })) });
    if (this.records.length > 30) this.records.shift();
    let bytes = 0;
    for (let i = this.records.length - 1; i >= 0; i--) {
      bytes += this.records[i].attachments.reduce((n, a) => n + (a.data?.length ?? 0), 0);
      if (bytes > 30 * 1024 * 1024) { this.records[i].unavailable = true; this.records[i].attachments = []; }
    }
  }
  latest(workspace: string) { return [...this.records].reverse().find(r => r.workspace === workspace); }
}
