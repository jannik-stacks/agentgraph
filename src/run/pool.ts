import { Deferred, Effect, Exit, FiberSet, Scope, type Semaphore } from 'effect';
import { type Run } from '../types.ts';

import type { syncIssue } from './sync.ts';

export const makeDrivePool = () => {
  const scope = Scope.makeUnsafe();
  return {
    syncs: Effect.runSync(Scope.provide(FiberSet.make(), scope)),
    driving: new Set<string>(),
    gates: new Map<number, Semaphore.Semaphore>(),
    due: new Map<number, string>(),
    cursor: new Date(Date.now() - 300_000).toISOString(),
    settled: [] as Run[],
    stop: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};

export const syncTracker = <A, E, R>(
  pool: ReturnType<typeof makeDrivePool>,
  sync: (fork: NonNullable<Parameters<typeof syncIssue>[5]>) => Effect.Effect<A, E, R | Scope.Scope>
): Effect.Effect<A, E, Exclude<R, Scope.Scope>> =>
  Effect.gen(function* () {
    const decided = yield* Deferred.make<A, E>();
    yield* FiberSet.run(
      pool.syncs,
      Effect.gen(function* () {
        const own = yield* FiberSet.make<Run | undefined>();
        const fork: Parameters<typeof sync>[0] = (id, effect) =>
          Effect.suspend(() => {
            if (pool.driving.has(id)) return Effect.void;
            pool.driving.add(id);
            return FiberSet.run(
              own,
              effect.pipe(
                Effect.tap(r => Effect.sync(() => r && pool.settled.push(r))),
                Effect.ensuring(Effect.sync(() => pool.driving.delete(id)))
              )
            );
          });
        yield* Effect.andThen(
          Effect.flatMap(Effect.exit(sync(fork)), exit => Deferred.done(decided, exit)),
          FiberSet.awaitEmpty(own)
        ).pipe(Effect.ensuring(FiberSet.clear(own)));
      }).pipe(Effect.scoped, Effect.ensuring(Deferred.interrupt(decided)))
    );
    return yield* Deferred.await(decided);
  });
