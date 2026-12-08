import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Stream } from 'effect';
import type { Rpc } from 'effect/rpc';
import { expect, it } from 'vitest';
import { readCommandLines } from '../src/command.ts';
import { RunCommand } from '../src/requests.ts';
import { runRunnerCall } from '../src/plugins/runners/serve.ts';
import { makeRunner, readConfiguredPlugins } from '../src/services.ts';
import { tmp } from './kit.ts';

it('is picked as the runner by name and answers each command without running it', async () => {
  const data = tmp('dry-run');
  const config = join(data, 'agentgraph.config.ts');
  const example = join(import.meta.dirname, '../examples/plugins/dry-run.ts');
  writeFileSync(
    config,
    `import dryRun from ${JSON.stringify(example)};\nexport default { harnesses: [], plugins: [dryRun] };\n`
  );
  const settings = { runner: 'dry-run', config, data, proxy: { url: 'http://127.0.0.1:4000' }, pluginEnv: {} };
  const runner = await Effect.runPromise(makeRunner(settings as never));
  const registry = await readConfiguredPlugins(config, { 'command.run': 'dry-run' });
  const dir = join(data, 'work');
  const lines = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(runner.open({ dir, input: '' }), receipt =>
        Stream.runCollect(
          readCommandLines(
            async (payload, signal) =>
              runRunnerCall(
                receipt,
                signal,
                async () =>
                  (await registry
                    .openRequests('engine', { data, env: {} }, signal)
                    .call(RunCommand, payload)) as AsyncIterable<Rpc.SuccessChunk<typeof RunCommand>>
              ),
            { cmd: 'rm', args: ['-rf', '/'], dir, env: {}, network: 'none', minutes: 1 }
          )
        )
      )
    )
  );
  expect([...lines]).toEqual(['would run: rm -rf /', { code: 0, used: { peak: 0, cpu: 0 } }]);
});
