import { Deferred, Effect, Exit, Fiber, Redacted, Scope, Stream } from 'effect';
import type { Rpc } from 'effect/rpc';
import { expect, it } from 'vitest';
import { definePlugin, readPlugins } from '../src/plugin.ts';
import { ReadCredential, ReplayCommand, RunCommand } from '../src/requests.ts';
import type { RunCommandCall } from '../src/command.ts';
import type { RunnerCheckout } from '../src/runner.ts';
import { makeSandbox, Sandbox } from '../src/sandbox.ts';
import { makeRunnerCall } from '../src/services.ts';
import { fileStore } from '../src/store.ts';
import { tmp } from './kit.ts';

const make = async (lines: RunnerCheckout['lines'], close: Effect.Effect<void> = Effect.void) => {
  const checkout = { lines };
  const registry = await readPlugins(
    [
      definePlugin({
        name: 'fixture',
        runner: () => Effect.succeed({ open: () => Effect.acquireRelease(Effect.succeed(checkout), () => close) }),
      }),
    ],
    undefined,
    { picks: { 'command.run': 'fixture' } }
  );
  const host = { data: tmp('data'), env: {} };
  const dir = tmp('work');
  const sent: Parameters<RunCommandCall>[] = [];
  return Effect.map(registry.runners.fixture!(host), runner => ({
    registry,
    host,
    dir,
    sent,
    layer: () =>
      makeSandbox({
        runner,
        run: makeRunnerCall((payload: typeof RunCommand.payloadSchema.Type, signal) => {
          sent.push([payload, signal]);
          return registry.openRequests('engine', host, signal).call(RunCommand, payload);
        }),
        readOutput: makeRunnerCall((payload: typeof ReplayCommand.payloadSchema.Type, signal) =>
          registry.openRequests('engine', host, signal).call(ReplayCommand, payload)
        ),
        openRequests: () => ({
          call: (async (request: { _tag: string }) =>
            request._tag === 'workspace.open' ? { dir, input: '', lease: 'lease' } : undefined) as never,
        }),
      }),
  }));
};

const command = (dir: string) => ({
  cmd: 'unused',
  args: [],
  dir,
  env: {},
  network: 'none' as const,
  minutes: 1,
});

it('replays every missed frame without restarting or cancelling the primary command', async () => {
  let executions = 0;
  const text = Array.from({ length: 500 }, (_, i) => `${i + 1}:${'x'.repeat(160)}`);
  const setup = await make(() => {
    executions++;
    return Stream.fromIterable([...text, { code: 0 }]);
  });
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        const sandbox = yield* Sandbox.pipe(Effect.provide(fixture.layer()));
        const scope = yield* Scope.make();
        const work = yield* sandbox.open({}).pipe(Effect.provideService(Scope.Scope, scope));
        const at20 = yield* Deferred.make<void>();
        const at300 = yield* Deferred.make<void>();
        const next20 = yield* Deferred.make<void>();
        const next300 = yield* Deferred.make<void>();
        let seen = 0;
        const primary = yield* Effect.forkChild(
          Stream.runCollect(
            sandbox.lines(command(work.dir), work, 'primary').pipe(
              Stream.tap(piece =>
                Effect.gen(function* () {
                  if (typeof piece !== 'string') return;
                  seen++;
                  if (seen === 20) {
                    yield* Deferred.succeed(at20, undefined);
                    yield* Deferred.await(next20);
                  }
                  if (seen === 300) {
                    yield* Deferred.succeed(at300, undefined);
                    yield* Deferred.await(next300);
                  }
                })
              )
            )
          )
        );
        yield* Deferred.await(at20);
        const initial = yield* Effect.scoped(
          Stream.runCollect(sandbox.readOutput!(work, 'primary', 0).pipe(Stream.take(20)))
        );
        yield* Deferred.succeed(next20, undefined);
        yield* Deferred.await(at300);
        const duplicate = yield* Effect.exit(
          Effect.scoped(Stream.runDrain(sandbox.lines(command(work.dir), work, 'primary')))
        );
        const following = yield* Effect.forkChild(
          Effect.scoped(Stream.runCollect(sandbox.readOutput!(work, 'primary', 20)))
        );
        yield* Deferred.succeed(next300, undefined);
        const output = yield* Fiber.join(primary);
        const recovered = yield* Fiber.join(following);
        const finished = yield* Effect.scoped(Stream.runCollect(sandbox.readOutput!(work, 'primary', 501)));
        const beyond = yield* Effect.exit(Effect.scoped(Stream.runCollect(sandbox.readOutput!(work, 'primary', 502))));
        yield* Scope.close(scope, Exit.void);
        const closed = yield* Effect.exit(Effect.scoped(Stream.runCollect(sandbox.readOutput!(work, 'primary', 0))));
        return { initial, recovered, output, duplicate, finished, beyond, closed };
      }).pipe(Effect.provide(fileStore(tmp('data'))))
    )
  );
  expect(result.initial.map(frame => frame.offset)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  expect(result.recovered.map(frame => frame.offset)).toEqual(Array.from({ length: 481 }, (_, i) => i + 21));
  expect(result.recovered.at(-1)).toEqual({ type: 'exit', offset: 501, code: 0 });
  expect(result.output).toEqual([...text, { code: 0 }]);
  expect(Buffer.byteLength(text.join('\n'))).toBeGreaterThan(65_536);
  expect(result.finished).toEqual([]);
  expect([result.duplicate, result.beyond, result.closed].map(Exit.isFailure<unknown, unknown>)).toEqual([
    true,
    true,
    true,
  ]);
  expect(executions).toBe(1);
});

it('binds identical paths and session names to their original runner receipt', async () => {
  const setup = await make(c => Stream.make(c.env.NAME!, { code: 0 }));
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        const first = yield* Sandbox.pipe(Effect.provide(fixture.layer()));
        const second = yield* Sandbox.pipe(Effect.provide(fixture.layer()));
        const oldScope = yield* Scope.make();
        const newScope = yield* Scope.make();
        const old = yield* first.open({}).pipe(Effect.provideService(Scope.Scope, oldScope));
        const next = yield* second.open({}).pipe(Effect.provideService(Scope.Scope, newScope));
        const a = yield* Stream.runCollect(
          first.lines({ ...command(fixture.dir), env: { NAME: 'first' } }, old, 'same')
        );
        const b = yield* Stream.runCollect(
          second.lines({ ...command(fixture.dir), env: { NAME: 'second' } }, next, 'same')
        );
        const oldOutput = yield* Effect.scoped(Stream.runCollect(first.readOutput!(old, 'same', 0)));
        const foreign = yield* Effect.exit(Effect.scoped(Stream.runCollect(first.readOutput!(next, 'same', 0))));
        const input = { dir: fixture.dir, session: 'same', after: 0 };
        const plugin = yield* Effect.exit(
          Effect.tryPromise(() => fixture.registry.openRequests('fixture', fixture.host).call(ReplayCommand, input))
        );
        const unbound = yield* Effect.exit(
          Effect.tryPromise(async () => {
            const frames = (await fixture.registry
              .openRequests('engine', fixture.host)
              .call(ReplayCommand, input)) as AsyncIterable<Rpc.SuccessChunk<typeof ReplayCommand>>;
            const output = [];
            for await (const frame of frames) output.push(frame);
            return output;
          })
        );
        yield* Scope.close(oldScope, Exit.void);
        const surviving = yield* Effect.scoped(Stream.runCollect(second.readOutput!(next, 'same', 0)));
        yield* Scope.close(newScope, Exit.void);
        return { a, b, oldOutput, foreign, plugin, unbound, surviving };
      }).pipe(Effect.provide(fileStore(tmp('data'))))
    )
  );
  expect(result.a).toEqual(['first', { code: 0 }]);
  expect(result.b).toEqual(['second', { code: 0 }]);
  expect(result.oldOutput).toEqual([
    { type: 'line', offset: 1, text: 'first' },
    { type: 'exit', offset: 2, code: 0 },
  ]);
  expect(result.surviving).toEqual([
    { type: 'line', offset: 1, text: 'second' },
    { type: 'exit', offset: 2, code: 0 },
  ]);
  expect([result.foreign, result.plugin, result.unbound].map(Exit.isFailure<unknown, unknown>)).toEqual([
    true,
    true,
    true,
  ]);
});

it('retains cancellation as an error and releases the primary credentials', async () => {
  let secret = '';
  const setup = await make(c => {
    secret = Redacted.value(c.secrets!.TOKEN!);
    return Stream.concat(Stream.make('started'), Stream.never);
  });
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        const sandbox = yield* Sandbox.pipe(Effect.provide(fixture.layer()));
        const work = yield* sandbox.open({});
        const first = yield* Effect.scoped(
          Stream.runCollect(
            sandbox
              .lines({ ...command(work.dir), secrets: { TOKEN: Redacted.make('session-secret') } }, work, 'cancelled')
              .pipe(Stream.take(1))
          )
        );
        const replay = yield* Effect.exit(Effect.scoped(Stream.runCollect(sandbox.readOutput!(work, 'cancelled', 1))));
        const [payload, signal] = fixture.sent[0]!;
        const credential = yield* Effect.exit(
          Effect.tryPromise(() =>
            fixture.registry.openRequests('fixture', fixture.host, signal).call(ReadCredential, {
              reference: payload.credentials.TOKEN!,
            })
          )
        );
        return { first, replay, credential };
      }).pipe(Effect.provide(fileStore(tmp('data'))))
    )
  );
  expect(result.first).toEqual(['started']);
  expect(secret).toBe('session-secret');
  expect([result.replay, result.credential].map(Exit.isFailure<unknown, unknown>)).toEqual([true, true]);
});

it('replays a silent exit and refuses invalid or unavailable cursors', async () => {
  const setup = await make(() => Stream.make({ code: 0 }));
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        const sandbox = yield* Sandbox.pipe(Effect.provide(fixture.layer()));
        const work = yield* sandbox.open({});
        yield* Stream.runDrain(sandbox.lines(command(work.dir), work, 'silent'));
        const output = yield* Effect.scoped(Stream.runCollect(sandbox.readOutput!(work, 'silent', 0)));
        const finished = yield* Effect.scoped(Stream.runCollect(sandbox.readOutput!(work, 'silent', 1)));
        const refused = yield* Effect.forEach([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, 2], after =>
          Effect.exit(Effect.scoped(Stream.runCollect(sandbox.readOutput!(work, 'silent', after))))
        );
        return { output, finished, refused };
      }).pipe(Effect.provide(fileStore(tmp('data'))))
    )
  );
  expect(result.output).toEqual([{ type: 'exit', offset: 1, code: 0 }]);
  expect(result.finished).toEqual([]);
  expect(result.refused.map(Exit.isFailure)).toEqual([true, true, true, true]);
});

it('stops active execution and wakes its follower when the workspace closes', async () => {
  let stopped = 0;
  const setup = await make(() =>
    Stream.concat(Stream.make('started'), Stream.never).pipe(Stream.ensuring(Effect.sync(() => stopped++)))
  );
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        const sandbox = yield* Sandbox.pipe(Effect.provide(fixture.layer()));
        const scope = yield* Scope.make();
        const work = yield* sandbox.open({}).pipe(Effect.provideService(Scope.Scope, scope));
        const started = yield* Deferred.make<void>();
        const followed = yield* Deferred.make<void>();
        const primary = yield* Effect.forkChild(
          Stream.runDrain(
            sandbox
              .lines(command(work.dir), work, 'closing')
              .pipe(Stream.tap(() => Deferred.succeed(started, undefined)))
          )
        );
        yield* Deferred.await(started);
        const follower = yield* Effect.forkChild(
          Effect.scoped(
            Stream.runDrain(
              sandbox.readOutput!(work, 'closing', 0).pipe(Stream.tap(() => Deferred.succeed(followed, undefined)))
            )
          )
        );
        yield* Deferred.await(followed);
        yield* Scope.close(scope, Exit.void);
        return {
          primary: yield* Effect.exit(Fiber.join(primary)),
          follower: yield* Effect.exit(Fiber.join(follower)),
        };
      }).pipe(Effect.provide(fileStore(tmp('data'))))
    )
  );
  expect([result.primary, result.follower].map(Exit.isFailure)).toEqual([true, true]);
  expect(stopped).toBe(1);
});

it('can cancel an idle follower without waiting for more primary output', async () => {
  const setup = await make(() => Stream.make('first', 'second', { code: 0 }));
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        const sandbox = yield* Sandbox.pipe(Effect.provide(fixture.layer()));
        const work = yield* sandbox.open({});
        const started = yield* Deferred.make<void>();
        const followed = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let seen = false;
        const primary = yield* Effect.forkChild(
          Stream.runCollect(
            sandbox.lines(command(work.dir), work, 'idle').pipe(
              Stream.tap(() =>
                Effect.gen(function* () {
                  if (seen) return;
                  seen = true;
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                })
              )
            )
          )
        );
        yield* Deferred.await(started);
        const follower = yield* Effect.forkChild(
          Effect.scoped(
            Stream.runDrain(
              sandbox.readOutput!(work, 'idle', 0).pipe(Stream.tap(() => Deferred.succeed(followed, undefined)))
            )
          )
        );
        yield* Deferred.await(followed);
        yield* Effect.yieldNow;
        const stop = yield* Effect.forkChild(Fiber.interrupt(follower));
        const stopped = yield* Effect.raceFirst(
          Effect.as(Fiber.join(stop), true),
          Effect.as(Effect.sleep('1 second'), false)
        );
        yield* Deferred.succeed(release, undefined);
        const output = yield* Fiber.join(primary);
        yield* Fiber.join(stop);
        return { stopped, output };
      }).pipe(Effect.provide(fileStore(tmp('data'))))
    )
  );
  expect(result.stopped).toBe(true);
  expect(result.output).toEqual(['first', 'second', { code: 0 }]);
});

it('waits for command cleanup before releasing the workspace', async () => {
  const cleanup = await Effect.runPromise(Deferred.make<void>());
  const release = await Effect.runPromise(Deferred.make<void>());
  const events: string[] = [];
  const setup = await make(
    () =>
      Stream.concat(Stream.make('started'), Stream.never).pipe(
        Stream.ensuring(
          Effect.gen(function* () {
            events.push('command closing');
            yield* Deferred.succeed(cleanup, undefined);
            yield* Deferred.await(release);
            events.push('command closed');
          })
        )
      ),
    Effect.sync(() => {
      events.push('workspace closed');
    })
  );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        const sandbox = yield* Sandbox.pipe(Effect.provide(fixture.layer()));
        const scope = yield* Scope.make();
        const work = yield* sandbox.open({}).pipe(Effect.provideService(Scope.Scope, scope));
        const started = yield* Deferred.make<void>();
        const primary = yield* Effect.forkChild(
          Effect.exit(
            Stream.runDrain(
              sandbox
                .lines(command(work.dir), work, 'cleanup')
                .pipe(Stream.tap(() => Deferred.succeed(started, undefined)))
            )
          )
        );
        yield* Deferred.await(started);
        const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
        yield* Deferred.await(cleanup);
        events.push('cleanup pending');
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(closing);
        yield* Fiber.join(primary);
      }).pipe(Effect.provide(fileStore(tmp('data'))))
    )
  );
  expect(events).toEqual(['command closing', 'cleanup pending', 'command closed', 'workspace closed']);
});

it('preserves primary output without retaining printed credentials for replay', async () => {
  const setup = await make(c => Stream.make(`token=${Redacted.value(c.secrets!.TOKEN!)}`, { code: 0 }));
  const output = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        const sandbox = yield* Sandbox.pipe(Effect.provide(fixture.layer()));
        const work = yield* sandbox.open({});
        const primary = yield* Stream.runCollect(
          sandbox.lines(
            {
              ...command(work.dir),
              secrets: { TOKEN: Redacted.make('session-secret') },
            },
            work,
            'secret'
          )
        );
        return { primary, replay: yield* Stream.runCollect(sandbox.readOutput!(work, 'secret', 0)) };
      }).pipe(Effect.provide(fileStore(tmp('data'))))
    )
  );
  expect(output.primary).toEqual(['token=session-secret', { code: 0 }]);
  expect(output.replay).toEqual([
    { type: 'line', offset: 1, text: 'token=[redacted]' },
    { type: 'exit', offset: 2, code: 0 },
  ]);
});
