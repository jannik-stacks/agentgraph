import { setTimeout as sleep } from 'node:timers/promises';
import type { Event, WatchContext, WatchInstance } from '../plugin.ts';
import { readFileUnder, writeFileUnder } from '../read.ts';

const lookbackMs = 300_000;
const chunkSize = 500;
const heldPath = 'held.json';

type Held = { due?: number; events: Event[] };

const parseHeld = (text: string | undefined): Held => (text ? JSON.parse(text) : { events: [] });

const holding = new Map<string, Promise<unknown>>();

export const pickReadyEvents = (
  dir: string,
  found: readonly Event[],
  waitMs: number,
  group: (issue: number) => number = issue => issue
) => {
  const next = (holding.get(dir) ?? Promise.resolve()).then(async () => {
    const now = Date.now();
    const at = (m: Event) => Date.parse(m.at);
    const kept = parseHeld(await readFileUnder(dir, heldPath)).events;
    const all = [...new Map([...kept, ...found].map(m => [`${m.issue}:${m.kind}:${m.id}`, m])).values()];
    const ready: Event[] = [];
    const held: Held = { events: [] };
    for (const burst of Map.groupBy(
      all.toSorted((a, b) => at(a) - at(b)),
      m => group(m.issue)
    ).values()) {
      const trusted = burst.findLast(m => m.trusted);
      const quiet = trusted ? at(trusted) + waitMs : -Infinity;
      let start = burst.length;
      if (quiet > now)
        do start--;
        while (start > 0 && at(burst[start]!) - at(burst[start - 1]!) < waitMs);
      ready.push(...burst.slice(0, start));
      held.events.push(...burst.slice(start));
      if (start < burst.length) held.due = Math.min(held.due ?? Infinity, quiet);
    }
    await writeFileUnder(dir, heldPath, JSON.stringify(held));
    return ready.toSorted((a, b) => at(a) - at(b));
  });
  holding.set(
    dir,
    next.catch(() => {})
  );
  return next;
};

export const pollEvery = (
  context: Pick<WatchContext, 'readInstances' | 'deliver'>,
  read: (instance: WatchInstance, since: string) => Promise<Event[]>,
  { gapMs = 60_000, tickMs = 1000 } = {}
) => {
  const last = new Map<string, number>();
  const poked = new Set<string>();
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
  const isDue = async (i: WatchInstance, now: number) => {
    const read = last.get(i.name) ?? -Infinity;
    const due = parseHeld(await i.files.read(heldPath)).due ?? Infinity;
    return (
      !reading.has(i.name) &&
      (now - read >= i.every * 60_000 || (poked.has(i.name) && now - read >= gapMs) || (read < due && now >= due))
    );
  };
  const loop = (async () => {
    while (!stopped.signal.aborted) {
      for (const i of await context.readInstances()) {
        if (!(await isDue(i, Date.now()))) continue;
        poked.delete(i.name);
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
