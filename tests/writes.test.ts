import { Effect, Layer } from 'effect';
import { expect, test } from 'vitest';
import { makeFolderLayer } from '../src/plugins/folder.ts';
import { writeSubject } from '../src/tracker.ts';
import { readSubject } from '../src/reads.ts';
import { getOperationKey, useRunLink, writeOnce } from '../src/run/settle.ts';
import { fileStore, Store } from '../src/store.ts';
import { bodies, fresh, world } from './world.ts';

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
