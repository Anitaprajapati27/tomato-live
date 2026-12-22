import { Redis } from "ioredis";
import { config } from "../../config.js";

type Listener = (msg: string) => void;
type Entry = { fns: Set<Listener>; ready: Promise<unknown> };

// A connection in subscribe mode can't run other commands, so it gets its own client
const sub = new Redis(config.REDIS_URL);
sub.on("error", (e) => console.error("redis subscriber error:", e.message));

const entries = new Map<string, Entry>();

sub.on("message", (channel: string, msg: string) => {
  const e = entries.get(channel);
  if (!e) return;
  for (const fn of e.fns) {
    try { fn(msg); } catch (err) { console.error("listener failed", err); }
  }
});

// Resolves only once Redis has confirmed the subscription
export async function subscribe(channel: string, fn: Listener): Promise<() => void> {
  let e = entries.get(channel);
  if (!e) {
    const created: Entry = { fns: new Set(), ready: sub.subscribe(channel) };
    created.ready.catch(() => { if (entries.get(channel) === created) entries.delete(channel); });
    entries.set(channel, created);
    e = created;
  }
  e.fns.add(fn);
  try { await e.ready; } catch (err) { e.fns.delete(fn); throw err; }

  const entry = e;
  return () => {
    entry.fns.delete(fn);
    if (entry.fns.size === 0 && entries.get(channel) === entry) {
      entries.delete(channel);
      sub.unsubscribe(channel).catch(() => {});
    }
  };
}

export function closeHub() { sub.disconnect(); }