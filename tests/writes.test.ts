import { Effect, Layer } from 'effect';
import { expect, test } from 'vitest';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { readSubject, Subjects, writeSubject } from '../src/subjects.ts';
import { getOperationKey, useRunLink, writeOnce, writeStatus } from '../src/run/settle.ts';
import { transition } from '../src/workflow.ts';
import { fileStore, Store } from '../src/store.ts';
import { bodies, fresh, graph, w, world } from './world.ts';

test('a retry after a crash between the post and its receipt posts once', async () => {
  const where = world();
  const run = fresh();
  const question = { kind: 'comment', body: 'Which greeting?' } as const;
  const key = getOperationKey(run, 7, question, 'question');
  const ask = writeOnce(run, 7, key, writeSubject(7, question), question).pipe(useRunLink(run));
  const store = fileStore(where.data);
  const crashing = Layer.effect(
    Store,
    Effect.map(Store, s => ({ ...s, trace: () => Effect.die(new Error('crash before the receipt')) }))
  ).pipe(Layer.provide(store));
  const tracker = makeFolderLayer(where.tracker);
  const exit = await Effect.runPromiseExit(ask.pipe(Effect.provide(Layer.merge(tracker, crashing))));
  expect(exit._tag).toBe('Failure');
  const applied = await Effect.runPromise(
    Effect.andThen(
      Effect.flatMap(Store, s => s.put(run)),
      ask
    ).pipe(Effect.provide(Layer.merge(tracker, store)))
  );
  expect(applied).toMatchObject({ ok: true, operation: key, issue: 7 });
  const issue = await Effect.runPromise(readSubject(7).pipe(Effect.provide(tracker)));
  expect(bodies(issue).filter(body => body.includes('Which greeting?'))).toHaveLength(1);
});

test('a replayed status of a waiting run posts its question once before the run is saved', async () => {
  const where = world();
  const { statusUnsynced: _shown, ...running } = fresh();
  const asked = transition(w, running, { kind: 'ask', question: 'Which greeting?' });
  expect(asked.status).toBe('waiting');
  const layer = Layer.merge(makeFolderLayer(where.tracker), fileStore(where.data));
  const issue = await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.flatMap(Store, s => s.put(running));
      yield* writeStatus(w, asked, graph);
      yield* writeStatus(w, asked, graph);
      return yield* readSubject(7);
    }).pipe(Effect.provide(layer))
  );
  expect(bodies(issue).filter(body => body.includes('Which greeting?'))).toHaveLength(1);
});

test('a status goes to the tracker that holds the run subject, not the one selected now', async () => {
  const where = world();
  const switched = Layer.effect(
    Subjects,
    Effect.map(Subjects, s => ({ ...s, tracker: { ...s.tracker, plugin: 'other' } }))
  ).pipe(Layer.provide(makeFolderLayer(where.tracker)));
  const saved = await Effect.runPromise(
    writeStatus(w, fresh(), graph).pipe(Effect.provide(Layer.merge(switched, fileStore(where.data))))
  );
  expect(saved.statusUnsynced).toBeUndefined();
});
