import { Deferred, Effect, Exit, FiberMap, FiberSet, Scope, type Semaphore } from 'effect';
import { type Run } from '../types.ts';

import type { syncIssue } from './sync.ts';

export const makeDrivePool = () => {
  const scope = Scope.makeUnsafe();
  return {
    syncs: Effect.runSync(Scope.provide(FiberSet.make(), scope)),
    drives: Effect.runSync(Scope.provide(FiberMap.make<string>(), scope)),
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
    const fork: Parameters<typeof sync>[0] = (id, effect) =>
      FiberMap.run(
        pool.drives,
        id,
        Effect.tap(effect, r => Effect.sync(() => r && pool.settled.push(r))),
        {
          onlyIfMissing: true,
        }
      ).pipe(Effect.asVoid);
    yield* FiberSet.run(
      pool.syncs,
      Effect.flatMap(Effect.exit(Effect.scoped(sync(fork))), exit => Deferred.done(decided, exit)).pipe(
        Effect.ensuring(Deferred.interrupt(decided))
      )
    );
    return yield* Deferred.await(decided);
  });
