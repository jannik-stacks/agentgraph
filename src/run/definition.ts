import { join } from 'node:path';
import { Effect, Struct } from 'effect';
import { loadGraph, makeGraphDefinition, type Graph } from '../folder.ts';
import type { RunRecord } from '../record.ts';
import { findPathUnder } from '../read.ts';
import { Store, StoreError, writeFileAtomic } from '../store.ts';

export const readRunGraph = (graph: Graph, run: Pick<RunRecord, 'id' | 'definition'>) =>
  Effect.gen(function* () {
    const path = (yield* Store).getRunDir(run.id);
    const snapshot = run.definition;
    const failed = (message: string) => new StoreError({ path, cause: new Error(message) });
    if (!snapshot) return yield* failed('saved workflow definition is missing; migrate this run before resuming');
    if (makeGraphDefinition(Struct.omit(snapshot, ['hash'])).hash !== snapshot.hash)
      return yield* failed('saved workflow definition hash does not match its content');
    const dir = join(path, 'definition', snapshot.hash);
    yield* Effect.tryPromise({
      try: async () => {
        for (const [file, { text, executable }] of Object.entries(snapshot.files)) {
          writeFileAtomic(await findPathUnder(dir, file), text, { mode: executable ? 0o500 : 0o400 });
        }
      },
      catch: cause => new StoreError({ path: dir, cause }),
    });
    if (graph.definition?.hash === snapshot.hash) return { ...graph, dir, sha: snapshot.hash };
    const harnesses = graph.harnesses.toSorted(
      (a, b) => Number(b.name === snapshot.defaultHarness) - Number(a.name === snapshot.defaultHarness)
    );
    const saved = yield* loadGraph(dir, harnesses, snapshot.harness, [], undefined, graph.registry).pipe(
      Effect.mapError(cause => new StoreError({ path: dir, cause }))
    );
    return {
      ...graph,
      ...saved,
      repo: graph.repo,
      keys: graph.keys,
      limits: graph.limits,
      sha: snapshot.hash,
      ...(graph.commands && { commands: graph.commands }),
    };
  });
