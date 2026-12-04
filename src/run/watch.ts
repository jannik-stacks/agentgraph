import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Effect } from 'effect';
import type { Graph } from '../folder.ts';
import { type Engine, makePluginFiles, Refused, type WatchContext, type WatchInstance } from '../plugin.ts';
import { fileStore, Store } from '../store.ts';
import { isOnSubject, type RunRecord } from '../types.ts';
import { isRunDone } from '../workflow.ts';
import { appendInboxEvents, readInbox, removeOldInboxEvents } from './inbox.ts';
import { pickTriggerSettings } from './events.ts';
import type { Instruction } from './instruction.ts';

type Watch = (more: Pick<WatchContext, 'readInstances' | 'engine' | 'deliver'>) => Promise<() => Promise<void>>;

export type ServedInstance = Omit<WatchInstance, 'files' | 'on'> & {
  watches: Record<string, Watch>;
  tracker: string;
  graph: Pick<Graph, 'workflows'>;
  data: string;
  drive: (instruction: Instruction) => Promise<RunRecord[]>;
  lap: () => void;
  sweep: () => void;
};

const readStore = (i: ServedInstance) => Effect.runSync(Store.pipe(Effect.provide(fileStore(i.data))));

const makeEngine = (plugin: string, listServed: () => ServedInstance[]): Engine => {
  const findRun = async (id: string) => {
    for (const i of listServed()) {
      const run = await Effect.runPromise(readStore(i).get(id));
      if (run) return { i, run };
    }
    throw new Refused({ reason: `no run ${id}` });
  };
  const drive = async (
    i: ServedInstance,
    call: Omit<Extract<Instruction, { verb: string }>, 'id' | 'at' | 'source'>
  ) => {
    const source = { origin: 'cli', actor: plugin, trusted: true } as const;
    const [run] = await i
      .drive({ ...call, id: randomUUID(), at: new Date().toISOString(), source })
      .catch((e: Error) => {
        throw new Refused({ reason: e.message });
      });
    i.sweep();
    if (run && isOnSubject(run)) return run;
    throw new Refused({ reason: `${call.verb} changed no run` });
  };
  const change =
    (verb: string) =>
    async ({ id, ...input }: { id: string } & Record<string, string | undefined>) =>
      drive((await findRun(id)).i, { verb, run: id, input: input as Record<string, string> });
  return {
    startRun: async ({ instance, workflow, subject, ...input }) => {
      const i = listServed().find(s => s.name === instance);
      if (!i) throw new Refused({ reason: `plugin ${plugin} does not serve ${instance}` });
      return drive(i, { verb: 'start', workflow, issue: Number(subject), input });
    },
    tellRun: change('answer'),
    endSession: change('cancel'),
    stopRun: change('stop'),
    moveRun: change('move'),
    restartRun: change('restart'),
    readRun: async ({ id }) => ({ run: (await findRun(id)).run }),
    listRuns: async ({ subject, workflow, live }) =>
      (await Promise.all(listServed().map(i => Effect.runPromise(readStore(i).list(workflow ? { workflow } : {})))))
        .flat()
        .filter(
          r => (subject === undefined || r.subject.id === subject) && (live === undefined || live !== isRunDone(r))
        ),
  };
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
      if (plugin !== i.tracker) return { why: `plugin ${plugin}: events come only from the tracker ${i.tracker}` };
      const stamped = events.map(m => ({ ...m, plugin }));
      const { pending, ...result } = await Effect.runPromise(appendInboxEvents(i.data, stamped));
      if (sweep) i.sweep();
      if (pending) lap(i);
      return result;
    };
  const listServed = (plugin: string) => [...served.values()].filter(i => Object.hasOwn(i.watches, plugin));
  const makeContext = (plugin: string): Pick<WatchContext, 'readInstances' | 'engine' | 'deliver'> => ({
    readInstances: async () =>
      listServed(plugin).map(({ watches: _, tracker: _t, graph, drive: _d, lap: _l, sweep: _s, data, ...i }) => ({
        ...i,
        on: pickTriggerSettings(graph),
        files: makePluginFiles(data, plugin),
      })),
    engine: makeEngine(plugin, () => listServed(plugin)),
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
