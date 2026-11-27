import { setTimeout as sleep } from 'node:timers/promises';
import type { Event, WatchContext, WatchInstance } from '../plugin.ts';

const lookbackMs = 300_000;
const chunkSize = 500;

export const pollEvery = (
  context: WatchContext,
  read: (instance: WatchInstance, since: string) => Promise<Event[]>,
  { gapMs = 60_000, tickMs = 1000 } = {}
) => {
  const last = new Map<string, number>();
  const poked = new Map<string, number>();
  const reading = new Map<string, Promise<void>>();
  const stopped = new AbortController();
  const readOnce = async (i: WatchInstance) => {
    const start = Date.now();
    last.set(i.name, start);
    const cursor = Date.parse((await i.files.read('cursor'))?.trim() || new Date(start - lookbackMs).toISOString());
    const events = (await read(i, new Date(cursor - lookbackMs).toISOString())).toSorted(
      (a, b) => Date.parse(a.at) - Date.parse(b.at)
    );
    for (let k = 0; k < events.length; k += chunkSize) {
      const chunk = events.slice(k, k + chunkSize);
      const delivered = await context.deliver({ instance: i.name, events: chunk });
      if ('why' in delivered) throw new Error(delivered.why);
      await i.files.write('cursor', new Date(Math.min(Date.parse(chunk.at(-1)!.at), start)).toISOString());
    }
    await i.files.write('cursor', new Date(start).toISOString());
  };
  const isDue = (i: WatchInstance, now: number) => {
    const since = now - (last.get(i.name) ?? -Infinity);
    return !reading.has(i.name) && (since >= i.every * 60_000 || (poked.has(i.name) && since >= gapMs));
  };
  const loop = (async () => {
    while (!stopped.signal.aborted) {
      for (const i of context.readInstances()) {
        if (!isDue(i, Date.now())) continue;
        const left = poked.get(i.name);
        if (left) poked.set(i.name, left - 1);
        else poked.delete(i.name);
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
    poke: (instance: string) => void poked.set(instance, 1),
    stop: async () => {
      stopped.abort();
      await loop;
      await Promise.all(reading.values());
    },
  };
};
