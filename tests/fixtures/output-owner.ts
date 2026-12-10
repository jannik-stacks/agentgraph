import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Deferred, Effect, Exit, Scope, Stream } from 'effect';
import { definePlugin, readPlugins } from '../../src/plugin.ts';
import { RunCommand, ReplayCommand } from '../../src/requests.ts';
import { makeSandbox, Sandbox } from '../../src/sandbox.ts';
import { makeRunnerCall } from '../../src/services.ts';
import { startRunOutput } from '../../src/output.ts';
import { fileStore } from '../../src/store.ts';

const [data, mode] = process.argv.slice(2);
const scope = await Effect.runPromise(Scope.make());
const at20 = await Effect.runPromise(Deferred.make<void>());
const at300 = await Effect.runPromise(Deferred.make<void>());
const workdir = join(data!, 'work');
await mkdir(workdir, { recursive: true });
let executions = 0;
const plugin = definePlugin({ name: 'process', runner: () => Effect.succeed({
  open: () => Effect.succeed({
    lines: () => {
      executions++;
      return mode === 'silent'
        ? Stream.concat(Stream.make('waiting'), Stream.never)
        : Stream.fromIterable(Array.from({ length: 500 }, (_, i) => `${i + 1}:${'x'.repeat(160)}`)).pipe(
          Stream.tap(text => Effect.gen(function* () {
            const number = Number(text.split(':')[0]);
            if (number === 21) {
              process.send?.({ kind: 'paused', at: 20 });
              yield* Deferred.await(at20);
            }
            if (number === 301) {
              process.send?.({ kind: 'paused', at: 300 });
              yield* Deferred.await(at300);
            }
          })),
          Stream.concat(Stream.make({ code: 3 }))
        );
    },
  }),
}) });
const registry = await readPlugins([plugin], undefined, { data: data!, picks: { 'command.run': 'process' } });
const host = { data: data!, env: {} };
const runner = await Effect.runPromise(Scope.provide(registry.runners.process!(host), scope));
const run = makeRunnerCall((payload: typeof RunCommand.payloadSchema.Type, signal) =>
  registry.openRequests('engine', host, signal).call(RunCommand, payload));
const replay = makeRunnerCall((payload: typeof ReplayCommand.payloadSchema.Type, signal) =>
  registry.openRequests('engine', host, signal).call(ReplayCommand, payload));
const layer = makeSandbox({
  runner, run, readOutput: replay,
  publish: (receipt, dir) => startRunOutput(data!, (session, after, signal) =>
    replay(receipt)({ dir, session, after }, signal)),
  openRequests: () => ({
    call: (async (request: { _tag: string }) =>
      request._tag === 'workspace.open' ? { dir: workdir, input: '', lease: 'lease' } : undefined) as never,
  }),
});
const sandbox = await Effect.runPromise(Scope.provide(Sandbox.pipe(Effect.provide(layer)), scope));
const work = await Effect.runPromise(Scope.provide(sandbox.open({}), scope).pipe(Effect.provide(fileStore(data!))));
const primary = Effect.runPromise(Scope.provide(Stream.runCollect(sandbox.lines({
  cmd: 'unused', args: [], dir: workdir, env: {}, network: 'none', minutes: 1,
}, work, 'command', 'r1')), scope));
void primary.then(
  output => process.send?.({ kind: 'finished', count: output.length, executions }),
  () => process.send?.({ kind: 'stopped', executions })
);
process.on('message', async message => {
  if (message === 'resume20') await Effect.runPromise(Deferred.succeed(at20, undefined));
  if (message === 'resume300') await Effect.runPromise(Deferred.succeed(at300, undefined));
  if (message === 'close') {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await primary.catch(() => undefined);
    process.send?.({ kind: 'closed', executions });
  }
});
process.send?.({ kind: 'ready' });
