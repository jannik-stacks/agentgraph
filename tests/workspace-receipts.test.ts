import { Effect, Exit, Scope, Stream } from 'effect';
import { expect, it } from 'vitest';
import { makeSharedRunner } from '../src/plugins/runners/serve.ts';
import { makeSandbox, Sandbox } from '../src/sandbox.ts';
import { makeRunnerCall } from '../src/services.ts';
import { fileStore } from '../src/store.ts';
import { runInProcess, tmp } from './kit.ts';

it('executes only with the original live workspace receipt', async () => {
  const dir = tmp('work');
  const workspace = { dir, input: '', lease: 'lease' };
  let executed = 0;
  const checkout = {
    lines: () => {
      executed++;
      return Stream.make('owned', { code: 0 });
    },
  };
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const runner = yield* makeSharedRunner(Effect.succeed({ open: () => Effect.succeed(checkout) }));
        const makeLayer = () =>
          makeSandbox({
            runner,
            run: makeRunnerCall(runInProcess),
            openRequests: () => ({
              call: (async (request: { _tag: string }) =>
                request._tag === 'workspace.open' ? workspace : undefined) as never,
            }),
          });
        const sandbox = yield* Sandbox.pipe(Effect.provide(makeLayer()));
        const other = yield* Sandbox.pipe(Effect.provide(makeLayer()));
        const older = yield* Scope.make();
        const newer = yield* Scope.make();
        const first = yield* sandbox.open({}).pipe(Effect.provideService(Scope.Scope, older));
        const second = yield* sandbox.open({}).pipe(Effect.provideService(Scope.Scope, newer));
        const command = { cmd: 'unused', args: [], dir, env: {}, network: 'none' as const, minutes: 1 };
        const missing = yield* Effect.exit(sandbox.exec(command));
        const stale = yield* Effect.exit(sandbox.exec(command, first));
        const copied = yield* Effect.exit(sandbox.exec(command, structuredClone(second)));
        const foreign = yield* Effect.exit(sandbox.exec({ ...command, dir: tmp('foreign') }, second));
        const unrelated = yield* Effect.exit(other.exec(command, second));
        const output = yield* sandbox.exec(command, { ...second });
        yield* Scope.close(older, Exit.void);
        const surviving = yield* sandbox.exec(command, second);
        yield* Scope.close(newer, Exit.void);
        const closed = yield* Effect.exit(sandbox.exec(command, second));
        return { first, second, missing, stale, copied, foreign, unrelated, output, surviving, closed };
      }).pipe(Effect.provide(fileStore(tmp('data'))))
    )
  );
  expect(result.first).not.toBe(result.second);
  expect(JSON.stringify(result.second)).toBe(JSON.stringify(workspace));
  expect(
    [result.missing, result.stale, result.copied, result.foreign, result.unrelated, result.closed].map(Exit.isFailure)
  ).toEqual([true, true, true, true, true, true]);
  expect([result.output.output, result.surviving.output]).toEqual(['owned\n', 'owned\n']);
  expect(executed).toBe(2);
});
