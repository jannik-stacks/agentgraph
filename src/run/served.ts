import { dirname } from 'node:path';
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

export const removeUnserved = (i: Pick<ServedInstance, 'name' | 'data'>) => {
  for (const [key, s] of serving) if (unserved.has(s) && (s.name === i.name || s.data === i.data)) serving.delete(key);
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
  removeUnserved(i);
  serving.set(i.data, local);
  return local;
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
