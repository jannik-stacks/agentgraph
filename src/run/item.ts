import { Effect, Schema } from 'effect';
import type { Graph } from '../folder.ts';
import { JsonValue } from '../meta.ts';
import type { ItemData } from '../plugin.ts';
import { Tracker } from '../tracker.ts';
import { TrackerError } from '../types.ts';

const findSchema = (graph: Pick<Graph, 'registry'>, owner: string) => {
  const declared = graph.registry.data[owner];
  if (!declared) throw new Error(`plugin ${owner} declares no data`);
  return declared.schema as Schema.Codec<unknown, unknown>;
};

const useData = <A>(
  f: (tracker: Required<Pick<Tracker['Service'], 'readData' | 'writeData'>>) => Effect.Effect<A, TrackerError>
) =>
  Effect.flatMap(Tracker, ({ readData, writeData }) =>
    readData && writeData
      ? f({ readData, writeData })
      : Effect.fail(new TrackerError({ message: 'the tracker keeps no item data' }))
  );

export const makeItemData = (
  graph: Pick<Graph, 'registry'>,
  plugin: string,
  issue: number,
  run: <A>(effect: Effect.Effect<A, TrackerError, Tracker>) => Promise<A>
): ItemData => ({
  read: async (owner = plugin) => {
    if (owner !== plugin && !graph.registry.data[plugin]?.reads?.includes(owner))
      throw new Error(`plugin ${plugin} reads only its own data and the owners it lists in data.reads`);
    const schema = findSchema(graph, owner);
    const value = (await run(useData(t => t.readData(issue))))[owner];
    return value === undefined ? undefined : Schema.decodeUnknownSync(schema)(value);
  },
  write: async value => {
    const encoded = Schema.decodeUnknownSync(JsonValue)(Schema.encodeUnknownSync(findSchema(graph, plugin))(value));
    await run(useData(t => t.writeData(issue, plugin, encoded)));
  },
});
