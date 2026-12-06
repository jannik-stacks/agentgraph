import { dirname, resolve } from 'node:path';
import { Effect } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { Instruction } from '../event.ts';
import type { Graph } from '../folder.ts';
import type { Requests } from '../requests.ts';
import { getRunInstance, Store } from '../store.ts';
import { Subjects } from '../subjects.ts';
import type { RunRecord } from '../types.ts';

export type ServedInstance = {
  name: string;
  repo: string;
  every: number;
  dir?: string;
  instancesChanged?: Record<string, (more: Rpc.Payload<Requests['instances.changed']>) => Promise<unknown>>;
  tracker: string;
  unready?: string;
  graph: Pick<Graph, 'workflows' | 'commands' | 'trust' | 'agents'>;
  data: string;
  drive: (instruction: Instruction) => Promise<RunRecord[]>;
};

export const serving = new Map<string, ServedInstance>();
const unserved = new WeakSet<ServedInstance>();

export const getServed = () => {
  const all = [...serving.values()];
  return all.filter(
    s => !unserved.has(s) || !all.some(o => !unserved.has(o) && (o.name === s.name || o.data === s.data))
  );
};

const findServedInstance = (i: Omit<ServedInstance, 'every' | 'drive'>) => {
  const known = [...serving.values()].find(s => s.data === i.data && !unserved.has(s));
  if (known) return known;
  const local: ServedInstance = {
    ...i,
    every: Infinity,
    drive: async () => {
      throw new Error(`the engine does not serve ${i.name}`);
    },
  };
  unserved.add(local);
  serving.set(resolve(i.data), local);
  return local;
};

export const removeFallback = (data: string) => {
  const local = serving.get(resolve(data));
  if (local && unserved.has(local)) serving.delete(resolve(data));
};

export const findRunInstance = (graph: Graph, id: string) =>
  Effect.gen(function* () {
    const { tracker } = yield* Subjects;
    const runDir = (yield* Store).getRunDir(id);
    return findServedInstance({
      name: getRunInstance(runDir),
      repo: graph.repo,
      data: dirname(runDir),
      graph,
      tracker: tracker.plugin,
      ...(tracker.dir !== undefined && { dir: tracker.dir }),
    });
  });
