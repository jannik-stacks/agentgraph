import { setTimeout as sleep } from 'node:timers/promises';
import { Effect } from 'effect';
import type { Graph } from '../folder.ts';
import { makePluginFiles, type WatchContext, type WatchInstance } from '../plugin.ts';
import { appendInboxEvents, readInbox, removeOldInboxEvents } from './inbox.ts';

type Watch = (more: Pick<WatchContext, 'readInstances' | 'deliver'>) => Promise<() => Promise<void>>;

export type ServedInstance = Omit<WatchInstance, 'files' | 'on'> & {
  watches: Record<string, Watch>;
  graph: Pick<Graph, 'workflows'> & { registry: Pick<Graph['registry'], 'triggers'> };
  data: string;
  lap: () => void;
  sweep: () => void;
};

const readClaimedOn = (graph: ServedInstance['graph'], plugin: string) =>
  Object.fromEntries(
    Object.values(graph.workflows).flatMap(w => {
      const own = Object.entries(w.on).filter(([key]) => graph.registry.triggers[key]?.plugin === plugin);
      return own.length ? [[w.name, Object.fromEntries(own)]] : [];
    })
  );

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
      const stamped = events.map(m => (m.trigger ? { ...m, trusted: true, trigger: { ...m.trigger, plugin } } : m));
      const { pending, ...result } = await Effect.runPromise(appendInboxEvents(i.data, stamped));
      if (sweep) i.sweep();
      if (pending) lap(i);
      return result;
    };
  const makeContext = (plugin: string): Pick<WatchContext, 'readInstances' | 'deliver'> => ({
    readInstances: async () =>
      [...served.values()]
        .filter(i => Object.hasOwn(i.watches, plugin))
        .map(({ watches: _, graph, lap: _l, sweep: _s, data, ...i }) => ({
          ...i,
          on: readClaimedOn(graph, plugin),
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
