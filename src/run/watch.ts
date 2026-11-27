import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import type { PluginFiles, WatchContext, WatchInstance, WatchMember } from '../plugin.ts';
import { findPathUnder, maxPluginFileBytes, readFileUnder } from '../read.ts';
import { writeFileAtomic } from '../store.ts';
import { appendInboxEvents, readInbox, removeOldInboxRows, removeStaleInboxEvents } from './inbox.ts';

type ServedInstance = Omit<WatchInstance, 'files'> & {
  plugin: string;
  watch?: WatchMember;
  data: string;
  lap: () => void;
  sweep: () => void;
};

const makePluginFiles = (root: string): PluginFiles => ({
  read: path => readFileUnder(root, path),
  write: async (path, text) => {
    if (Buffer.byteLength(text) > maxPluginFileBytes) throw new Error(`${path}: over ${maxPluginFileBytes} bytes`);
    writeFileAtomic(await findPathUnder(root, path), text);
  },
});

export const makeWatchHost = ({ retryMs = 30_000 } = {}) => {
  const retries = new Map<string, NodeJS.Timeout>();
  const lap = (i: ServedInstance) => {
    i.lap();
    if (retries.has(i.name)) return;
    const retry = setTimeout(() => {
      retries.delete(i.name);
      if (served.get(i.name) === i && readInbox(i.data).pending.length) lap(i);
    }, retryMs);
    retry.unref();
    retries.set(i.name, retry);
  };
  const stops = new Map<string, () => Promise<void>>();
  const served = new Map<string, ServedInstance>();
  const deliver =
    (plugin: string): WatchContext['deliver'] =>
    async ({ instance, events, sweep }) => {
      const i = served.get(instance);
      if (i?.plugin !== plugin) return { why: `plugin ${plugin} does not serve ${instance}` };
      const { pending, ...result } = await Effect.runPromise(appendInboxEvents(i.data, events));
      if (sweep) i.sweep();
      if (pending) lap(i);
      return result;
    };
  const makeContext = (plugin: string): WatchContext => ({
    readInstances: () =>
      [...served.values()]
        .filter(i => i.plugin === plugin)
        .map(({ name, every, dir, data, readEvents }) => ({
          name,
          every,
          ...(dir !== undefined && { dir }),
          files: makePluginFiles(join(data, 'plugins', plugin)),
          readEvents,
        })),
    deliver: deliver(plugin),
  });
  return {
    serve: async (i: ServedInstance) => {
      served.set(i.name, i);
      if (i.watch && !stops.has(i.plugin)) stops.set(i.plugin, await i.watch(makeContext(i.plugin)));
      await Effect.runPromise(removeOldInboxRows(i.data));
      const stale = await Effect.runPromise(removeStaleInboxEvents(i.data, i.every * 60_000));
      if (stale)
        await i
          .readEvents(new Date(Date.parse(stale) - 300_000).toISOString())
          .then(events => deliver(i.plugin)({ instance: i.name, events }))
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
