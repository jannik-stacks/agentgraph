import { Effect, Schema } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { Graph } from '../folder.ts';
import { JsonValue } from '../meta.ts';
import type { ItemData } from '../plugin.ts';
import { makeSubject } from '../event.ts';
import type { PluginRequest } from '../requests.ts';
import { Subjects, SubjectReadData, SubjectWriteData } from '../subjects.ts';
import { TrackerError } from '../types.ts';

const findSchema = (graph: Pick<Graph, 'registry'>, owner: string) => {
  const declared = graph.registry.data[owner];
  if (!declared) throw new Error(`plugin ${owner} declares no data`);
  return declared.schema as Schema.Codec<unknown, unknown>;
};

const useData = <R extends PluginRequest>(request: R, issue: number, payload: Rpc.Payload<R>) =>
  Effect.flatMap(Subjects, subjects =>
    subjects.handles(request)
      ? subjects.send(request, payload, makeSubject(subjects.tracker, issue))
      : Effect.fail(new TrackerError({ message: 'the tracker keeps no item data' }))
  );

export const makeItemData = (
  graph: Pick<Graph, 'registry'>,
  plugin: string,
  issue: number,
  run: <A>(effect: Effect.Effect<A, TrackerError, Subjects>) => Promise<A>
): ItemData => ({
  read: async (owner = plugin) => {
    if (owner !== plugin && !graph.registry.data[plugin]?.reads?.includes(owner))
      throw new Error(`plugin ${plugin} reads only its own data and the owners it lists in data.reads`);
    const schema = findSchema(graph, owner);
    const value = (await run(useData(SubjectReadData, issue, undefined)))[owner];
    return value === undefined ? undefined : Schema.decodeUnknownSync(schema)(value);
  },
  write: async value => {
    const encoded = Schema.decodeUnknownSync(JsonValue)(Schema.encodeUnknownSync(findSchema(graph, plugin))(value));
    await run(useData(SubjectWriteData, issue, { owner: plugin, value: encoded }));
  },
});
