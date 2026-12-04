import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Effect } from 'effect';
import { makeHandler } from '../define.ts';
import { defineEngine } from '../dispatch.ts';
import type { Graph } from '../folder.ts';
import { type IntakeContext, makePluginFiles, type WatchContext, type WatchInstance } from '../plugin.ts';
import { engine, type PluginRequest, Refused } from '../requests.ts';
import { fileStore, Store } from '../store.ts';
import { isOnSubject, type RunRecord } from '../types.ts';
import type { VerbCall } from '../event.ts';
import { isRunDone } from '../workflow.ts';
import { appendInboxEvents, readInbox, removeOldInboxEvents } from './inbox.ts';
import { pickTriggerSettings } from './events.ts';
import { formatRunBranch } from './pull/branch.ts';
import type { Instruction } from './instruction.ts';

type Watch = (more: Pick<WatchContext, 'readInstances' | 'deliver'>) => Promise<() => Promise<void>>;

export type ServedInstance = Omit<WatchInstance, 'files' | 'on'> & {
  watches: Record<string, Watch>;
  instancesChanged?: Record<string, (more: { instances: ReturnType<typeof readOn>[] }) => Promise<unknown>>;
  tracker: string;
  graph: Pick<Graph, 'workflows' | 'commands'>;
  data: string;
  drive: (instruction: Instruction) => Promise<RunRecord[]>;
  lap: () => void;
  sweep: () => void;
};
type Intake = (more: Pick<IntakeContext, 'instances'>) => Promise<void>;

const makeWatchInstance = (
  plugin: string,
  { watches: _, instancesChanged: _c, tracker: _t, graph, drive: _d, lap: _l, sweep: _s, data, ...i }: ServedInstance
): WatchInstance => ({
  ...i,
  on: pickTriggerSettings(graph),
  files: makePluginFiles(data, plugin),
});

const readOn = (i: Pick<ServedInstance, 'name' | 'graph'>) => ({ name: i.name, on: pickTriggerSettings(i.graph) });

const readStore = (i: ServedInstance) => Effect.runSync(Store.pipe(Effect.provide(fileStore(i.data))));

const served = new Map<string, ServedInstance>();

const makeEngine = (listServed: () => ServedInstance[]) => {
  const view = <R extends RunRecord>(i: ServedInstance, run: R) => {
    const branch = formatRunBranch(i.graph.workflows[run.workflow], run);
    return { ...run, ...(branch !== undefined && { branch }) };
  };
  const listNamed = (instance?: string) => listServed().filter(i => (instance ?? i.name) === i.name);
  const findRun = async ({ id, instance }: { id: string; instance?: string | undefined }) => {
    const found = (
      await Promise.all(listNamed(instance).map(async i => ({ i, run: await Effect.runPromise(readStore(i).get(id)) })))
    ).flatMap(({ i, run }) => (run ? [{ i, run: view(i, run) }] : []));
    if (found.length > 1)
      throw new Refused({ reason: `run ${id} is in ${found.map(f => f.i.name).join(' and ')}; name the instance` });
    if (!found[0]) throw new Refused({ reason: `no run ${id}` });
    return found[0];
  };
  const drive = async (i: ServedInstance, instruction: Instruction) => {
    const [run] = await i.drive(instruction).catch((e: Error) => {
      throw new Refused({ reason: e.message });
    });
    i.sweep();
    if (run && isOnSubject(run)) return view(i, run);
    throw new Refused({ reason: `${'verb' in instruction ? instruction.verb : instruction.kind} changed no run` });
  };
  const call = (
    i: ServedInstance,
    actor: string,
    { at = new Date().toISOString(), ...c }: Omit<VerbCall, 'id' | 'source' | 'at'> & Partial<Pick<VerbCall, 'at'>>
  ) => drive(i, { ...c, id: randomUUID(), at, source: { origin: actor, actor, trusted: true } });
  const change = (request: PluginRequest, verb: string) =>
    makeHandler(request as typeof engine.readRun, async (payload, { caller }) => {
      const { id, instance, ...input } = payload as typeof payload & Record<string, string>;
      return call((await findRun({ id, instance })).i, caller, { verb, run: id, input }) as never;
    });
  return {
    ...makeHandler(engine.readInstances, async () => listServed().map(readOn)),
    ...makeHandler(engine.startRun, async ({ instance, workflow, subject, at, ...input }, { caller }) => {
      const i = listServed().find(s => s.name === instance);
      if (!i) throw new Refused({ reason: `the engine does not serve ${instance}` });
      return call(i, caller, { verb: 'start', workflow, issue: Number(subject), input, ...(at && { at }) });
    }),
    ...change(engine.tellRun, 'answer'),
    ...change(engine.endSession, 'cancel'),
    ...change(engine.stopRun, 'stop'),
    ...change(engine.moveRun, 'move'),
    ...change(engine.restartRun, 'restart'),
    ...makeHandler(engine.asideRun, async ({ id, instance, text }, { caller }) => ({
      run: await drive((await findRun({ id, instance })).i, { kind: 'aside', run: id, text, actor: caller }),
    })),
    ...makeHandler(engine.readRun, async given => ({ run: (await findRun(given)).run })),
    ...makeHandler(engine.writeTrace, async ({ id, instance, data }, { caller }) => {
      if (Buffer.byteLength(JSON.stringify(data)) > 16_384)
        throw new Refused({ reason: `trace data from plugin ${caller} is over 16 KiB` });
      const { i, run } = await findRun({ id, instance });
      const at = new Date().toISOString();
      await Effect.runPromise(readStore(i).trace(id, { at, step: run.step, plugin: caller, data }));
      return { at };
    }),
    ...makeHandler(engine.listRuns, async ({ instance, subject, workflow, live }) =>
      (
        await Promise.all(
          listNamed(instance).map(async i =>
            (await Effect.runPromise(readStore(i).list(workflow ? { workflow } : {}))).map(r => view(i, r))
          )
        )
      )
        .flat()
        .filter(
          r => (subject === undefined || r.subject.id === subject) && (live === undefined || live !== isRunDone(r))
        )
    ),
  };
};

defineEngine(makeEngine(() => [...served.values()]));

export const runTrackerIntake = async (i: ServedInstance, intake: Intake) => {
  served.set(i.name, i);
  await intake({ instances: [makeWatchInstance(i.tracker, i)] }).finally(
    () => served.get(i.name) === i && served.delete(i.name)
  );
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
  const mine = new Set<ServedInstance>();
  const listeners = new Map<
    string,
    { tell: NonNullable<ServedInstance['instancesChanged']>[string]; last: Promise<unknown> }
  >();
  const tellInstances = () =>
    Promise.all(
      [...listeners].map(([plugin, t]) => {
        const instances = [...mine].filter(i => Object.hasOwn(i.instancesChanged ?? {}, plugin)).map(readOn);
        return (t.last = t.last
          .then(() => t.tell({ instances }))
          .catch((e: Error) => console.error(`${plugin}: instances.changed failed: ${e.message}`)));
      })
    );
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
  const makeContext = (plugin: string): Pick<WatchContext, 'readInstances' | 'deliver'> => ({
    readInstances: async () => listServed(plugin).map(i => makeWatchInstance(plugin, i)),
    deliver: deliver(plugin),
  });
  return {
    serve: async (i: ServedInstance) => {
      served.set(i.name, i);
      mine.add(i);
      for (const [plugin, tell] of Object.entries(i.instancesChanged ?? {}))
        if (!listeners.has(plugin)) listeners.set(plugin, { tell, last: Promise.resolve() });
      for (const [plugin, watch] of Object.entries(i.watches))
        if (!stops.has(plugin)) stops.set(plugin, await watch(makeContext(plugin)));
      await tellInstances();
      const stale = await Effect.runPromise(removeOldInboxEvents(i.data, i.every * 60_000));
      if (stale)
        await i
          .readEvents(new Date(Date.parse(stale) - 300_000).toISOString())
          .then(events => appendInboxEvents(i.data, events).pipe(Effect.runPromise))
          .catch((e: Error) => console.error(`${i.name}: the stale inbox was not read again: ${e.message}`));
      lap(i);
      return () => (served.get(i.name) === i && served.delete(i.name), mine.delete(i), tellInstances());
    },
    stop: () => {
      for (const retry of retries.values()) clearTimeout(retry);
      for (const i of mine) if (served.get(i.name) === i) served.delete(i.name);
      mine.clear();
      return Promise.race([
        Promise.all([
          tellInstances(),
          ...[...stops.values()].map(stop => stop().catch((e: Error) => console.error(`watch stop: ${e.message}`))),
        ]),
        sleep(10_000),
      ]);
    },
  };
};
