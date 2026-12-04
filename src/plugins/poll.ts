import { setTimeout as sleep } from 'node:timers/promises';
import type { Event, WatchContext, WatchInstance } from '../plugin.ts';

const lookbackMs = 300_000;
const chunkSize = 500;

export const pollEvery = (
  context: Pick<WatchContext, 'readInstances' | 'deliver'>,
  read: (instance: WatchInstance, since: string) => Promise<Event[]>,
  { gapMs = 60_000, tickMs = 1000, debounceMs = 0 } = {}
) => {
  const last = new Map<string, number>();
  const due = new Map<string, number>();
  const poked = new Set<string>();
  const reading = new Map<string, Promise<void>>();
  const stopped = new AbortController();
  const readOnce = async (i: WatchInstance) => {
    const start = Date.now();
    last.set(i.name, start);
    const cursor = Date.parse((await i.files.read('cursor'))?.trim() || new Date(start - lookbackMs).toISOString());
    const found = (await read(i, new Date(cursor - lookbackMs).toISOString())).toSorted(
      (a, b) => Date.parse(a.at) - Date.parse(b.at)
    );
    const young = found.filter(m => m.trusted && Math.max(0, start - Date.parse(m.at)) < debounceMs);
    const loud = new Set(young.map(m => m.issue));
    const events = found.filter(m => !loud.has(m.issue));
    const kept = Math.min(start, ...found.filter(m => loud.has(m.issue)).map(m => Date.parse(m.at)));
    if (young[0]) due.set(i.name, Date.parse(young[0].at) + debounceMs);
    for (let k = 0; k < events.length; k += chunkSize) {
      const chunk = events.slice(k, k + chunkSize);
      const delivered = await context.deliver({ instance: i.name, events: chunk });
      if ('why' in delivered) throw new Error(delivered.why);
      await i.files.write('cursor', new Date(Math.min(Date.parse(chunk.at(-1)!.at), kept)).toISOString());
    }
    await i.files.write('cursor', new Date(kept).toISOString());
  };
  const isDue = (i: WatchInstance, now: number) => {
    const since = now - (last.get(i.name) ?? -Infinity);
    return (
      !reading.has(i.name) &&
      (since >= i.every * 60_000 || (poked.has(i.name) && since >= gapMs) || now >= (due.get(i.name) ?? Infinity))
    );
  };
  const loop = (async () => {
    while (!stopped.signal.aborted) {
      for (const i of await context.readInstances()) {
        if (!isDue(i, Date.now())) continue;
        poked.delete(i.name);
        due.delete(i.name);
        reading.set(
          i.name,
          readOnce(i)
            .catch((e: unknown) => console.error(`poll ${i.name}: ${e instanceof Error ? e.message : String(e)}`))
            .finally(() => reading.delete(i.name))
        );
      }
      await sleep(tickMs, undefined, { signal: stopped.signal }).catch(() => {});
    }
  })();
  return {
    poke: (instance: string) => void poked.add(instance),
    stop: async () => {
      stopped.abort();
      await loop;
      await Promise.all(reading.values());
    },
  };
};
