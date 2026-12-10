// One instance per channel / recipient. Keys identify operation instances.
export function progressNotices(send: (text: string) => Promise<boolean>, initial = 5000, interval = 30000) {
  type Entry = { text: string; sent?: string; final: boolean; timer?: ReturnType<typeof setTimeout>; busy: boolean };
  const entries = new Map<string, Entry>();
  let closed = false;
  const flush = async (key: string, entry: Entry) => {
    if (closed || entry.busy || (!entry.final && entry.text === entry.sent)) return;
    entry.busy = true;
    const { text, final } = entry;
    let delivered = false;
    try { delivered = await send(text); } catch { /* Retain latest state for reconnect. */ }
    finally { entry.busy = false; }
    if (closed) return;
    if (delivered) entry.sent = text;
    if (final && delivered) entries.delete(key);
    else if (entry.final && !final) void flush(key, entry);
    else if (!entry.final && !entry.timer) schedule(key, entry, interval);
  };
  const schedule = (key: string, entry: Entry, ms: number) => {
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void flush(key, entry);
    }, ms);
    entry.timer.unref();
  };
  return {
    update(key: string, text: string, final = false) {
      if (closed) return;
      const entry = entries.get(key) ?? { text, final: false, busy: false };
      if (entry.final) return;
      entries.set(key, entry);
      entry.text = text;
      entry.final = final;
      if (final) { clearTimeout(entry.timer); entry.timer = undefined; void flush(key, entry); }
      else if (!entry.timer && !entry.busy) schedule(key, entry, entry.sent ? interval : initial);
    },
    ready() { for (const [key, entry] of entries) if (entry.final) void flush(key, entry); },
    close() { closed = true; for (const entry of entries.values()) clearTimeout(entry.timer); entries.clear(); },
  };
}
