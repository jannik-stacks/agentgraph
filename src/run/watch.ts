import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect, Semaphore, Stream, Struct } from 'effect';
import { makeHandler } from '../define.ts';
import { defineEngine } from '../dispatch.ts';
import type { Instruction, VerbCall } from '../event.ts';
import type { Graph } from '../folder.ts';
import { engine, type PluginRequest, Refused } from '../requests.ts';
import { fileStore, startRun, Store } from '../store.ts';
import { isOnSubject, type RunRecord } from '../types.ts';
import { isRunDone, readBranchTemplates } from '../workflow.ts';
import { findRouter, pickTriggerSettings, readRunSpend, writeReceivedEvents } from './events.ts';
import { formatRunBranch } from './pull/branch.ts';

export type ServedInstance = {
  name: string;
  repo: string;
  every: number;
  dir?: string;
  instancesChanged?: Record<string, (more: { instances: ReturnType<typeof readOn>[] }) => Promise<unknown>>;
  tracker: string;
  unready?: string;
  graph: Pick<Graph, 'workflows' | 'commands' | 'trust' | 'agents'>;
  data: string;
  drive: (instruction: Instruction) => Promise<RunRecord[]>;
};

const readOn = ({ graph, tracker, dir, ...i }: ServedInstance) => ({
  ...Struct.pick(i, ['name', 'repo', 'every', 'data']),
  on: pickTriggerSettings(graph),
  ...(graph.commands && { commands: graph.commands }),
  ...(findRouter(graph) && { router: findRouter(graph)!.name }),
  branches: readBranchTemplates(graph.workflows),
  tracker: { plugin: tracker, ...(dir !== undefined && { dir }), ...(graph.trust && { trust: graph.trust }) },
});

const readStore = (i: ServedInstance) => Effect.runSync(Store.pipe(Effect.provide(fileStore(i.data))));

const served = new Map<string, ServedInstance>();
const restoring = new Map<string, Semaphore.Semaphore>();

export const makeRunView = <R extends RunRecord>(i: Pick<ServedInstance, 'name' | 'graph' | 'data'>, run: R) =>
  Effect.gen(function* () {
    const w = i.graph.workflows[run.workflow];
    const branch = formatRunBranch(w, run);
    const spend = isOnSubject(run) ? yield* readRunSpend(run.id) : undefined;
    return {
      ...run,
      instance: i.name,
      ...(branch !== undefined && { branch }),
      ...(w && { steps: w.steps.map(s => s.name) }),
      ...(spend && { spend }),
    };
  }).pipe(Effect.provide(fileStore(i.data)));

const unserved = new WeakSet<ServedInstance>();
const dropUnserved = (i: Pick<ServedInstance, 'name' | 'data'>) => {
  for (const [key, s] of served) if (unserved.has(s) && (s.name === i.name || s.data === i.data)) served.delete(key);
};

export const findServedInstance = (i: Omit<ServedInstance, 'every' | 'drive'>) => {
  const known = [...served.values()].find(s => s.data === i.data && !unserved.has(s));
  if (known) return known;
  const local: ServedInstance = {
    ...i,
    every: Infinity,
    drive: async () => {
      throw new Error(`the engine does not serve ${i.name}`);
    },
  };
  unserved.add(local);
  dropUnserved(i);
  served.set(i.data, local);
  return local;
};

const makeEngine = (listServed: () => ServedInstance[]) => {
  const view = <R extends RunRecord>(i: ServedInstance, run: R) => Effect.runPromise(makeRunView(i, run));
  const listNamed = (instance?: string) => listServed().filter(i => (instance ?? i.name) === i.name);
  const findRun = async ({ id, instance }: { id: string; instance?: string | undefined }) => {
    const found = (
      await Promise.all(listNamed(instance).map(async i => ({ i, run: await Effect.runPromise(readStore(i).get(id)) })))
    ).flatMap(({ i, run }) => (run ? [{ i, run }] : []));
    if (found.length > 1)
      throw new Refused({ reason: `run ${id} is in ${found.map(f => f.i.name).join(' and ')}; name the instance` });
    if (!found[0]) throw new Refused({ reason: `no run ${id}` });
    return found[0];
  };
  const drive = async (i: ServedInstance, instruction: Instruction) => {
    if (i.unready !== undefined && !('source' in instruction && instruction.source.origin === i.tracker))
      throw new Refused({ reason: `instance ${i.name} is not ready yet: ${i.unready}`, busy: true });
    const [run] = await i.drive(instruction).catch((e: Error & { busy?: true }) => {
      throw new Refused({ reason: e.message, ...(e.busy && { busy: e.busy }) });
    });
    if (run && isOnSubject(run)) return await view(i, run);
    throw new Refused({ reason: `${'verb' in instruction ? instruction.verb : instruction.kind} changed no run` });
  };
  const call = (
    i: ServedInstance,
    caller: string,
    c: Omit<VerbCall, 'id' | 'source' | 'at'> & Partial<VerbCall>,
    actor = caller
  ) =>
    drive(i, {
      id: randomUUID(),
      at: new Date().toISOString(),
      ...c,
      source: { origin: caller, actor, trusted: true },
    });
  const readCallTime = (at?: string, key?: string) => {
    const time = at && new Date(Date.parse(at) || 0).toISOString();
    if (time && time.slice(0, 19) !== at.slice(0, 19)) throw new Refused({ reason: `${at} is not a real time` });
    return { ...(time && { at: time }), ...(key && { id: key }) };
  };
  const change = (request: PluginRequest, verb: string) =>
    makeHandler(request as typeof engine.readRun, async (payload, { caller }) => {
      const { id, instance, reply, at, actor, key, ...input } = payload as typeof payload & Record<string, string>;
      const from = { ...(reply && { issue: Number(reply) }), ...readCallTime(at, key) };
      return call((await findRun({ id, instance })).i, caller, { verb, run: id, ...from, input }, actor) as never;
    });
  return {
    ...makeHandler(engine.readInstances, async () => listServed().map(readOn)),
    ...makeHandler(engine.startRun, async ({ instance, workflow, subject, at, key, actor, ...input }, { caller }) => {
      const i = listServed().find(s => s.name === instance);
      if (!i) throw new Refused({ reason: `the engine does not serve ${instance}` });
      const start = { verb: 'start', workflow, issue: Number(subject), input, ...readCallTime(at, key) };
      return call(i, caller, start, actor);
    }),
    ...makeHandler(engine.restoreRuns, async ({ instance, runs }) => {
      const i = listServed().find(s => s.name === instance);
      if (!i) throw new Refused({ reason: `the engine does not serve ${instance}` });
      const store = readStore(i);
      const marker = join(i.data, 'restoring');
      const gate = restoring.get(i.data) ?? restoring.set(i.data, Semaphore.makeUnsafe(1)).get(i.data)!;
      return await Effect.runPromise(
        gate
          .withPermits(1)(
            Effect.gen(function* () {
              const needed = existsSync(marker) || !(yield* store.listRecords()).length;
              if (needed && runs) {
                yield* Effect.promise(() => mkdir(i.data, { recursive: true }).then(() => writeFile(marker, '')));
                for (const run of runs)
                  if (!(yield* store.getRecord(run.id))) yield* startRun({ ...run, sessions: {} });
                for (const run of runs)
                  if (!(yield* store.getRecord(run.id)))
                    return yield* new Refused({ reason: `run ${run.id} could not be restored` });
                yield* Effect.promise(() => rm(marker));
              }
              if (!needed || runs) delete i.unready;
              return { needed: needed && !runs };
            })
          )
          .pipe(Effect.provideService(Store, store))
      );
    }),
    ...change(engine.tellRun, 'answer'),
    ...change(engine.endSession, 'cancel'),
    ...change(engine.stopRun, 'stop'),
    ...change(engine.moveRun, 'move'),
    ...change(engine.restartRun, 'restart'),
    ...change(engine.resumeRun, 'resume'),
    ...change(engine.wakeRun, 'wake'),
    ...change(engine.archiveRun, 'archive'),
    ...change(engine.unarchiveRun, 'unarchive'),
    ...makeHandler(engine.readRun, async given => {
      const { i, run } = await findRun(given);
      return { run: await view(i, run) };
    }),
    ...makeHandler(engine.listCalls, async given => {
      const { i } = await findRun(given);
      const trace = await Effect.runPromise(Stream.runCollect(readStore(i).read(given.id)));
      return trace.flatMap(t => ('call' in t ? [t.call] : []));
    }),
    ...makeHandler(engine.writeTrace, async ({ id, instance, ...line }, { caller }) => {
      if (('events' in line ? line.events : [line]).some(x => Buffer.byteLength(JSON.stringify(x)) > 16_384))
        throw new Refused({ reason: `trace data from plugin ${caller} is over 16 KiB` });
      const { i, run } = await findRun({ id, instance });
      if ('events' in line)
        return Effect.runPromise(
          Effect.as(Effect.provideService(writeReceivedEvents(run, line.events), Store, readStore(i)), {
            at: new Date().toISOString(),
          })
        );
      const at = new Date().toISOString();
      const written = 'applied' in line ? line : { plugin: caller, data: line.data };
      await Effect.runPromise(readStore(i).trace(id, { at, step: run.step, ...written }));
      return { at };
    }),
    ...makeHandler(engine.listRuns, async ({ instance, subject, workflow, live }) =>
      (
        await Promise.all(
          listNamed(instance).map(async i =>
            Promise.all(
              (await Effect.runPromise(readStore(i).list(workflow ? { workflow } : {})))
                .filter(
                  r =>
                    (subject === undefined || r.subject.id === subject) && (live === undefined || live !== isRunDone(r))
                )
                .map(r => view(i, r))
            )
          )
        )
      ).flat()
    ),
  };
};

defineEngine(makeEngine(() => [...served.values()]));

export const makeWatchHost = () => {
  const mine = new Set<ServedInstance>();
  const listeners = new Map<
    string,
    { tell: NonNullable<ServedInstance['instancesChanged']>[string]; last: Promise<unknown> }
  >();
  const tellInstances = () =>
    Promise.all(
      [...listeners].map(([plugin, t]) => {
        const instances = [...mine].filter(i => Object.hasOwn(i.instancesChanged ?? {}, plugin)).map(readOn);
        const sent = t.last
          .then(() => t.tell({ instances }))
          .catch((e: Error) => {
            throw new Error(`${plugin}: instances.changed failed: ${e.message}`);
          });
        t.last = sent.catch(() => {});
        return sent;
      })
    );
  const tellLogged = () => tellInstances().catch((e: Error) => console.error(e.message));
  const unserve = (i: ServedInstance) => (served.get(i.name) === i && served.delete(i.name), mine.delete(i));
  return {
    serve: async (i: ServedInstance) => {
      dropUnserved(i);
      served.set(i.name, i);
      mine.add(i);
      if (Object.hasOwn(i.instancesChanged ?? {}, i.tracker))
        i.unready = `plugin ${i.tracker} has not answered instances.changed`;
      for (const [plugin, tell] of Object.entries(i.instancesChanged ?? {}))
        if (!listeners.has(plugin)) listeners.set(plugin, { tell, last: Promise.resolve() });
      await tellInstances().catch(async (e: unknown) => {
        unserve(i);
        await tellLogged();
        throw e;
      });
      delete i.unready;
      return () => (unserve(i), tellLogged());
    },
    stop: () => {
      for (const i of mine) unserve(i);
      return Promise.race([tellLogged(), sleep(10_000)]);
    },
  };
};
