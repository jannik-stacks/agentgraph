import { setTimeout as sleep } from 'node:timers/promises';
import { Effect } from 'effect';
import type { Event } from '../event.ts';
import type { Graph } from '../folder.ts';
import { makePluginFiles, type WatchContext, type WatchInstance } from '../plugin.ts';
import { appendInboxEvents, readInbox, removeOldInboxEvents } from './inbox.ts';
import { pickTriggerSettings } from './events.ts';

type Watch = (more: Pick<WatchContext, 'readInstances' | 'deliver'>) => Promise<() => Promise<void>>;

export type ServedInstance = Omit<WatchInstance, 'files' | 'on'> & {
  watches: Record<string, Watch>;
  tracker: string;
  graph: Pick<Graph, 'workflows'> & { registry: Pick<Graph['registry'], 'triggers'> };
  data: string;
  lap: () => void;
  sweep: () => void;
};

const whyRefused = (i: ServedInstance, plugin: string, m: Event) => {
  if (m.kind !== 'trigger')
    return plugin === i.tracker ? undefined : `a ${m.kind} event comes only from the tracker ${i.tracker}`;
  const key = m.trigger?.key ?? '';
  return i.graph.registry.triggers[key]?.plugin === plugin ? undefined : `it does not claim the on key ${key}`;
};

export const makeWatchHost = () => {
  const retries = new Map<string, NodeJS.Timeout>();
  const lap = (i: ServedInstance) => {
    i.lap();
    if (retries.has(i.name)) return;
    const retry = setTimeout(() => {
      retries.delete(i.name);
      if (served.get(i.name) === i && readInbox(i.data).pending.length) lap(i);
    }, 30_000);
    retry.unref();
    retries.set(i.name, retry);
  };
  const stops = new Map<string, () => Promise<void>>();
  const served = new Map<string, ServedInstance>();
  const deliver =
    (plugin: string): WatchContext['deliver'] =>
    async ({ instance, events, sweep }) => {
      const i = served.get(instance);
      if (!i || !Object.hasOwn(i.watches, plugin)) return { why: `plugin ${plugin} does not serve ${instance}` };
      const why = events.map(m => whyRefused(i, plugin, m)).find(Boolean);
      if (why) return { why: `plugin ${plugin}: ${why}` };
      const stamped = events.map(m => ({ ...m, plugin, ...(m.trigger && { trusted: true }) }));
      const { pending, ...result } = await Effect.runPromise(appendInboxEvents(i.data, stamped));
      if (sweep) i.sweep();
      if (pending) lap(i);
      return result;
    };
  const makeContext = (plugin: string): Pick<WatchContext, 'readInstances' | 'deliver'> => ({
    readInstances: async () =>
      [...served.values()]
        .filter(i => Object.hasOwn(i.watches, plugin))
        .map(({ watches: _, tracker: _t, graph, lap: _l, sweep: _s, data, ...i }) => ({
          ...i,
          on: pickTriggerSettings(graph),
          files: makePluginFiles(data, plugin),
        })),
    deliver: deliver(plugin),
  });
  return {
    serve: async (i: ServedInstance) => {
      served.set(i.name, i);
      for (const [plugin, watch] of Object.entries(i.watches))
        if (!stops.has(plugin)) stops.set(plugin, await watch(makeContext(plugin)));
      const stale = await Effect.runPromise(removeOldInboxEvents(i.data, i.every * 60_000));
      if (stale)
        await i
          .readEvents(new Date(Date.parse(stale) - 300_000).toISOString())
          .then(events => appendInboxEvents(i.data, events).pipe(Effect.runPromise))
          .catch((e: Error) => console.error(`${i.name}: the stale inbox was not read again: ${e.message}`));
      lap(i);
      return () => served.get(i.name) === i && served.delete(i.name);
    },
    stop: () => {
      for (const retry of retries.values()) clearTimeout(retry);
      return Promise.race([
        Promise.all(
          [...stops.values()].map(stop => stop().catch((e: Error) => console.error(`watch stop: ${e.message}`)))
        ),
        sleep(10_000),
      ]);
    },
  };
};
