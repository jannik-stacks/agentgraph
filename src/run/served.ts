import { dirname, resolve } from 'node:path';
import { Effect, Option } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { Instruction } from '../event.ts';
import type { Graph } from '../folder.ts';
import type { Requests } from '../requests.ts';
import { getRunInstance, Store } from '../store.ts';
import { Subjects } from '../subjects.ts';
import type { RunRecord } from '../record.ts';

export type ServedInstance = {
  name: string;
  repo: string;
  every: number;
  dir?: string;
  instancesChanged?: Record<string, (more: Rpc.Payload<Requests['instances.changed']>) => Promise<unknown>>;
  tracker?: string;
  unready?: string;
  initializing?: true;
  poke?: () => void;
  graph: Pick<Graph, 'workflows' | 'commands' | 'trust' | 'agents' | 'stacks'>;
  data: string;
  drive: (instruction: Instruction) => Promise<RunRecord[]>;
};

export const serving = new Map<string, ServedInstance>();
const unserved = new WeakSet<ServedInstance>();
const drives = new Map<string, number>();

export const getServed = () => {
  const all = [...serving.values()];
  return all.filter(
    s => !unserved.has(s) || !all.some(o => !unserved.has(o) && (o.name === s.name || o.data === s.data))
  );
};

export const findServedInstance = (i: Omit<ServedInstance, 'every' | 'drive'>) => {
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
  if (drives.get(resolve(i.data)) !== 0) serving.set(resolve(i.data), local);
  return local;
};

export const useFallback = (data: string) => {
  const key = resolve(data);
  const count = (step: number) => drives.set(key, (drives.get(key) ?? 0) + step).get(key);
  const release = () => count(-1) === 0 && unserved.has(serving.get(key)!) && serving.delete(key);
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.ensuring(
      Effect.andThen(
        Effect.sync(() => count(1)),
        effect
      ),
      Effect.sync(release)
    );
};

export const findRunInstance = (graph: Graph, id: string) =>
  Effect.gen(function* () {
    const source = yield* Effect.serviceOption(Subjects);
    const tracker = Option.getOrUndefined(source)?.tracker;
    const runDir = (yield* Store).getRunDir(id);
    return findServedInstance({
      name: getRunInstance(runDir),
      repo: graph.repo,
      data: dirname(runDir),
      graph,
      ...(tracker && { tracker: tracker.plugin, ...(tracker.dir !== undefined && { dir: tracker.dir }) }),
    });
  });
