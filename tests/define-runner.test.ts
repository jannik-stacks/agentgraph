import { Effect, Schema, Stream } from 'effect';
import { expect, it } from 'vitest';
import { readCommandLines } from '../src/command.ts';
import { definePlugin, readPlugins } from '../src/plugin.ts';
import { RunCommand } from '../src/requests.ts';
import { tmp } from './kit.ts';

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
  const lines = () =>
    readCommandLines(
      (payload, signal) => registry.openRequests('engine', host, signal).call(RunCommand, payload),
      command
    );
  const output = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const runner = yield* registry.runners.fixture!(host);
        yield* runner.open({ dir, base: 'main', git: { GIT_DIR: dir, GIT_WORK_TREE: dir }, input: '' });
        return yield* Stream.runCollect(lines());
      })
    )
  );
  expect(output).toEqual(['streamed', { code: 7 }]);
  expect(events).toEqual(['factory open', 'workspace open', 'workspace close', 'factory close']);
  await expect(Effect.runPromise(Effect.scoped(Stream.runCollect(lines())))).rejects.toThrow(
    'is not an open workspace'
  );
});

it('rejects a runner that also handles command.run', async () => {
  const plugin = definePlugin({
    name: 'fixture',
    runner: () => Effect.succeed({ open: () => Effect.die('unused') }),
    handles: [RunCommand],
    hooks: {
      async *'command.run'() {
        yield { type: 'exit' as const, code: 0 };
      },
    },
  });
  await expect(readPlugins([plugin])).rejects.toThrow('plugin fixture handles command.run twice');
});
