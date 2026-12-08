import { Effect, Exit, Schema, Scope, Stream } from 'effect';
import type { Rpc } from 'effect/rpc';
import { expect, it } from 'vitest';
import { readCommandLines } from '../src/command.ts';
import { definePlugin, readPlugins } from '../src/plugin.ts';
import { RunCommand } from '../src/requests.ts';
import { makeSharedRunner, runRunnerCall } from '../src/plugins/runners/serve.ts';
import type { RunnerCheckout } from '../src/runner.ts';
import { makeSandbox, Sandbox } from '../src/sandbox.ts';
import { makeRunnerCall } from '../src/services.ts';
import { fileStore } from '../src/store.ts';
import { runInProcess, tmp } from './kit.ts';

it.each([false, true])('keeps the newer checkout usable after an older close (reused receipt: %s)', async reused => {
  const dir = tmp('work');
  let count = 0;
  const receipt = { lines: () => Stream.make('shared', { code: 0 }) };
  const runner = makeSharedRunner(
    Effect.succeed({
      open: () =>
        Effect.sync(() => {
          const number = ++count;
          return reused ? receipt : { lines: () => Stream.make(String(number), { code: 0 }) };
        }),
    })
  );
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const shared = yield* runner;
        const sandbox = yield* Sandbox.pipe(
          Effect.provide(
            makeSandbox({
              runner: shared,
              run: makeRunnerCall(runInProcess),
              openRequests: () => ({
                call: (async (request: { _tag: string }) =>
                  request._tag === 'workspace.open' ? { dir, input: '', lease: 'lease' } : undefined) as never,
              }),
            })
          )
        );
        const old = yield* Scope.make();
        const next = yield* Scope.make();
        yield* sandbox.open({}).pipe(Effect.provideService(Scope.Scope, old));
        const work = yield* sandbox.open({}).pipe(Effect.provideService(Scope.Scope, next));
        yield* Scope.close(old, Exit.void);
        const command = { cmd: 'unused', args: [], dir, env: {}, network: 'none' as const, minutes: 1 };
        const output = yield* sandbox.exec(command, work);
        yield* Scope.close(next, Exit.void);
        const closed = yield* Effect.exit(sandbox.exec(command, work));
        const unregistered = yield* Effect.exit(
          Effect.scoped(Stream.runCollect(readCommandLines(runInProcess, command)))
        );
        return { work, output, closed, unregistered };
      }).pipe(Effect.provide(fileStore(tmp('data'))))
    )
  );
  expect(result.output).toMatchObject({ code: 0, output: reused ? 'shared\n' : '2\n' });
  expect(result.work).not.toHaveProperty('lines');
  expect(result.work).not.toHaveProperty('tools');
  expect(result.work).not.toHaveProperty('replay');
  expect(Exit.isFailure(result.closed)).toBe(true);
  expect(Exit.isFailure(result.unregistered)).toBe(true);
});

it('composes a scoped runner with settings, streams commands and unregisters closed workspaces', async () => {
  const events: string[] = [];
  const plugin = definePlugin({
    name: 'fixture',
    keys: { fixture: Schema.Struct({ text: Schema.String }) },
    runner: ({ settings }) =>
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => events.push('factory open')),
          () => Effect.sync(() => events.push('factory close'))
        );
        return {
          open: () =>
            Effect.as(
              Effect.acquireRelease(
                Effect.sync(() => events.push('workspace open')),
                () => Effect.sync(() => events.push('workspace close'))
              ),
              { lines: () => Stream.make(settings.text, { code: 7 }) }
            ),
        };
      }),
  });
  const registry = await readPlugins(
    [plugin],
    { fixture: { text: 'streamed' } },
    { picks: { 'command.run': 'fixture' } }
  );
  const host = { data: tmp('runner'), env: {} };
  const dir = tmp('work');
  const command = { cmd: 'unused', args: [], dir, env: {}, network: 'none' as const, minutes: 1 };
  let receipt!: RunnerCheckout;
  const lines = () =>
    readCommandLines(
      async (payload, signal) =>
        runRunnerCall(
          receipt,
          signal,
          async () =>
            (await registry.openRequests('engine', host, signal).call(RunCommand, payload)) as AsyncIterable<
              Rpc.SuccessChunk<typeof RunCommand>
            >
        ),
      command
    );
  const output = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const runner = yield* registry.runners.fixture!(host);
        receipt = yield* runner.open({ dir, input: '' });
        return yield* Stream.runCollect(lines());
      })
    )
  );
  expect(output).toEqual(['streamed', { code: 7 }]);
  expect(events).toEqual(['factory open', 'workspace open', 'workspace close', 'factory close']);
  await expect(Effect.runPromise(Effect.scoped(Stream.runCollect(lines())))).rejects.toThrow('no live runner receipt');
});

it('rejects a runner that also handles command.run', async () => {
  const plugin = definePlugin({
    name: 'fixture',
    runner: () => Effect.succeed({ open: () => Effect.die('unused') }),
    handles: [RunCommand],
    hooks: {
      async *'command.run'() {
        yield { type: 'exit' as const, offset: 1, code: 0 };
      },
    },
  });
  await expect(readPlugins([plugin])).rejects.toThrow('plugin fixture handles command.run twice');
});
