import { Deferred, Effect, Exit, Fiber, Scope, Stream } from 'effect';
import { expect, it } from 'vitest';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startRunOutput, readRunOutput } from '../src/output.ts';
import { makeInstanceHost, makeActionWebHandler } from '../src/engine.ts';
import { runActions } from '../src/actions.ts';
import { tmp } from './kit.ts';

it('requires authenticated served access before discovering live output', async () => {
  const host = makeInstanceHost({ data: tmp('output') });
  const handle = makeActionWebHandler(host);
  const watched = makeActionWebHandler(host, {}, true);
  const request = (web: typeof handle, user: string | undefined) =>
    Effect.runPromiseExit(
      runActions(
        'http://studio/',
        (input, init) => {
          const request = new Request(input, init);
          request.headers.set('x-agentgraph-user', 'local');
          return web(request, user);
        },
        actions => Stream.runDrain(actions.output({ id: 'run', session: 'one', after: 0 }))
      )
    );
  const results = await Promise.all([request(handle, undefined), request(watched, 'local')]);
  expect(results.map(Exit.isFailure<unknown, unknown>)).toEqual([true, true]);
  expect(String(results[0])).toContain('log in first');
  expect(String(results[1])).toContain('live output requires a served instance');
});

it('discovers only published sessions in their own store and releases idle readers on close', async () => {
  const data = tmp('output');
  await mkdir(join(data, 'run'), { recursive: true });
  const gate = await Effect.runPromise(Deferred.make<void>());
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const publish = yield* Scope.provide(
          startRunOutput(data, (_session, after, signal) =>
            Promise.resolve(
              Stream.toAsyncIterable(
                Stream.concat(
                  Stream.make({ type: 'line' as const, offset: after + 1, text: 'ready' }),
                  Stream.never
                ).pipe(
                  Stream.interruptWhen(
                    Effect.promise(
                      () =>
                        new Promise<void>(resolve => {
                          if (signal.aborted) resolve();
                          else signal.addEventListener('abort', () => resolve(), { once: true });
                        })
                    )
                  )
                )
              )
            )
          ),
          scope
        );
        yield* Scope.provide(publish({ id: 'run', session: 'one' }), scope);
        const first = yield* Effect.scoped(
          Stream.runCollect(readRunOutput(data, { id: 'run', session: 'one', after: 0 }).pipe(Stream.take(1)))
        );
        const foreign = yield* Effect.exit(
          Effect.scoped(Stream.runDrain(readRunOutput(tmp('foreign'), { id: 'run', session: 'one', after: 0 })))
        );
        const unknown = yield* Effect.exit(
          Effect.scoped(Stream.runDrain(readRunOutput(data, { id: 'run', session: 'unknown', after: 0 })))
        );
        const follower = yield* Effect.forkChild(
          Effect.scoped(
            Stream.runDrain(
              readRunOutput(data, { id: 'run', session: 'one', after: 1 }).pipe(
                Stream.tap(() => Deferred.succeed(gate, undefined))
              )
            )
          )
        );
        yield* Deferred.await(gate);
        yield* Scope.close(scope, Exit.void);
        const ended = yield* Effect.exit(Fiber.join(follower));
        const closed = yield* Effect.exit(
          Effect.scoped(Stream.runDrain(readRunOutput(data, { id: 'run', session: 'one', after: 0 })))
        );
        return { first, foreign, unknown, ended, closed };
      })
    )
  );
  expect(result.first).toEqual([{ type: 'line', offset: 1, text: 'ready' }]);
  expect(Exit.isFailure(result.ended)).toBe(true);
  expect([result.foreign, result.unknown, result.closed].map(Exit.isFailure<unknown, unknown>)).toEqual([
    true,
    true,
    true,
  ]);
});

it('does not retarget a published session and rejects a copied cross-store pointer', async () => {
  const data = tmp('output');
  const foreign = tmp('output');
  await Promise.all([data, foreign].map(root => mkdir(join(root, 'run'), { recursive: true })));
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const first = yield* startRunOutput(data, () =>
          Promise.resolve(Stream.toAsyncIterable(Stream.make({ type: 'exit', offset: 1, code: 0 })))
        );
        const second = yield* startRunOutput(data, () =>
          Promise.resolve(Stream.toAsyncIterable(Stream.make({ type: 'exit', offset: 1, code: 9 })))
        );
        yield* first({ id: 'run', session: 'same' });
        const duplicate = yield* Effect.exit(second({ id: 'run', session: 'same' }));
        yield* Effect.promise(async () => {
          const [name] = await readdir(join(data, 'run', '.output'));
          const target = join(foreign, 'run', '.output', name!);
          await mkdir(target, { recursive: true });
          await writeFile(
            join(target, 'reader.json'),
            await readFile(join(data, 'run', '.output', name!, 'reader.json'))
          );
        });
        const copied = yield* Effect.exit(
          Effect.scoped(Stream.runDrain(readRunOutput(foreign, { id: 'run', session: 'same', after: 0 })))
        );
        const output = yield* Effect.scoped(
          Stream.runCollect(readRunOutput(data, { id: 'run', session: 'same', after: 0 }))
        );
        return { duplicate, copied, output };
      })
    )
  );
  expect([result.duplicate, result.copied].map(Exit.isFailure<unknown, unknown>)).toEqual([true, true]);
  expect(result.output).toEqual([{ type: 'exit', offset: 1, code: 0 }]);
});
