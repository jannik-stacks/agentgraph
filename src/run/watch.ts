import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Effect, Struct } from 'effect';
import { makeHandler } from '../define.ts';
import { defineEngine } from '../dispatch.ts';
import type { Event, VerbCall } from '../event.ts';
import type { Graph } from '../folder.ts';
import { engine, type PluginRequest, Refused } from '../requests.ts';
import { fileStore, Store } from '../store.ts';
import { isOnSubject, type RunRecord } from '../types.ts';
import { isRunDone } from '../workflow.ts';
import { appendInboxEvents, readInbox, removeOldInboxEvents } from './inbox.ts';
import { findRouter, pickTriggerSettings } from './events.ts';
import { formatRunBranch } from './pull/branch.ts';
import type { Instruction } from './instruction.ts';

export type ServedInstance = {
  name: string;
  repo: string;
  every: number;
  dir?: string;
  readEvents: (since: string) => Promise<Event[]>;
  instancesChanged?: Record<string, (more: { instances: ReturnType<typeof readOn>[] }) => Promise<unknown>>;
  tracker: string;
  graph: Pick<Graph, 'workflows' | 'commands' | 'trust' | 'agents'>;
  data: string;
  drive: (instruction: Instruction) => Promise<RunRecord[]>;
  lap: () => void;
  sweep: () => void;
};

const readOn = ({ graph, tracker, dir, ...i }: ServedInstance) => ({
  ...Struct.pick(i, ['name', 'repo', 'every', 'data']),
  on: pickTriggerSettings(graph),
  ...(graph.commands && { commands: graph.commands }),
  ...(findRouter(graph) && { router: findRouter(graph)!.name }),
  tracker: { plugin: tracker, ...(dir !== undefined && { dir }), ...(graph.trust && { trust: graph.trust }) },
});

const readStore = (i: ServedInstance) => Effect.runSync(Store.pipe(Effect.provide(fileStore(i.data))));

const served = new Map<string, ServedInstance>();
const retries = new Map<ServedInstance, NodeJS.Timeout>();

const lap = (i: ServedInstance) => {
  i.lap();
  if (retries.has(i)) return;
  const retry = setTimeout(() => {
    retries.delete(i);
    if (served.get(i.name) === i && readInbox(i.data).pending.length) lap(i);
  }, 30_000);
  retry.unref();
  retries.set(i, retry);
};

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
    const [run] = await i.drive(instruction).catch((e: Error & { busy?: true }) => {
      throw new Refused({ reason: e.message, ...(e.busy && { busy: e.busy }) });
    });
    i.sweep();
    if (run && isOnSubject(run)) return view(i, run);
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
  const change = (request: PluginRequest, verb: string) =>
    makeHandler(request as typeof engine.readRun, async (payload, { caller }) => {
      const { id, instance, reply, at, actor, key, ...input } = payload as typeof payload & Record<string, string>;
      if (at && new Date(Date.parse(at) || 0).toISOString().slice(0, 19) !== at.slice(0, 19))
        throw new Refused({ reason: `${at} is not a real time` });
      const from = {
        ...(reply && { issue: Number(reply) }),
        ...(at && { at: new Date(at).toISOString() }),
        ...(key && { id: key }),
      };
      return call((await findRun({ id, instance })).i, caller, { verb, run: id, ...from, input }, actor) as never;
    });
  return {
    ...makeHandler(engine.readInstances, async () => listServed().map(readOn)),
    ...makeHandler(engine.startRun, async ({ instance, workflow, subject, ...input }, { caller }) => {
      const i = listServed().find(s => s.name === instance);
      if (!i) throw new Refused({ reason: `the engine does not serve ${instance}` });
      return call(i, caller, { verb: 'start', workflow, issue: Number(subject), input });
    }),
    ...change(engine.tellRun, 'answer'),
    ...change(engine.endSession, 'cancel'),
    ...change(engine.stopRun, 'stop'),
    ...change(engine.moveRun, 'move'),
    ...change(engine.restartRun, 'restart'),
    ...makeHandler(engine.readRun, async given => ({ run: (await findRun(given)).run })),
    ...makeHandler(engine.writeTrace, async ({ id, instance, data }, { caller }) => {
      if (Buffer.byteLength(JSON.stringify(data)) > 16_384)
        throw new Refused({ reason: `trace data from plugin ${caller} is over 16 KiB` });
      const { i, run } = await findRun({ id, instance });
      const at = new Date().toISOString();
      await Effect.runPromise(readStore(i).trace(id, { at, step: run.step, plugin: caller, data }));
      return { at };
    }),
    ...makeHandler(engine.deliverEvents, async ({ instance, events, sweep }, { caller }) => {
      const i = listServed().find(s => s.name === instance);
      if (!i) throw new Refused({ reason: `the engine does not serve ${instance}` });
      if (caller !== i.tracker) throw new Refused({ reason: `events come only from the tracker ${i.tracker}` });
      const stamped = events.map(m => ({ ...(m as object), plugin: caller }));
      const { pending, ...result } = await Effect.runPromise(appendInboxEvents(i.data, stamped));
      if (sweep) i.sweep();
      if (pending) lap(i);
      return result;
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
      served.set(i.name, i);
      mine.add(i);
      for (const [plugin, tell] of Object.entries(i.instancesChanged ?? {}))
        if (!listeners.has(plugin)) listeners.set(plugin, { tell, last: Promise.resolve() });
      await tellInstances().catch(async (e: unknown) => {
        unserve(i);
        await tellLogged();
        throw e;
      });
      const stale = await Effect.runPromise(removeOldInboxEvents(i.data, i.every * 60_000));
      if (stale)
        await i
          .readEvents(new Date(Date.parse(stale) - 300_000).toISOString())
          .then(events => appendInboxEvents(i.data, events).pipe(Effect.runPromise))
          .catch((e: Error) => console.error(`${i.name}: the stale inbox was not read again: ${e.message}`));
      lap(i);
      return () => (unserve(i), tellLogged());
    },
    stop: () => {
      for (const i of mine) {
        clearTimeout(retries.get(i));
        retries.delete(i);
        if (served.get(i.name) === i) served.delete(i.name);
      }
      mine.clear();
      return Promise.race([tellLogged(), sleep(10_000)]);
    },
  };
};
