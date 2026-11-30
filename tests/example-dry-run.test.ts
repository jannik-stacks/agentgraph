import { join } from 'node:path';
import { Effect, Stream } from 'effect';
import { describe, expect, it } from 'vitest';
import { readCommandLines, type RunCommandCall } from '../src/command.ts';
import { makeDispatch } from '../src/dispatch.ts';
import { readPicks, readPlugins } from '../src/plugin.ts';
import { RunCommand } from '../src/requests.ts';
import { makeTestHookContext } from './kit.ts';

const load = async (): Promise<RunCommandCall> => {
  const registry = await readPlugins(
    [],
    { './dry-run.ts': {} },
    {
      dir: join(import.meta.dirname, '../examples/plugins'),
      picks: { ...readPicks({}), 'command.run': 'dry-run' },
    }
  );
  return (payload, signal) =>
    makeDispatch(registry, () => ({ ...makeTestHookContext(), signal }))('engine', {
      caller: 'engine',
      subject: undefined,
      operation: 'op',
    }).need('command.run', payload, RunCommand);
};

describe('the dry-run example', () => {
  it('answers command.run with the argv and a clean exit instead of running it', async () => {
    const run = await load();
    const out = await Effect.runPromise(
      Stream.runCollect(
        readCommandLines(run, { cmd: 'rm', args: ['-rf', '/'], dir: '/work', env: {}, network: 'none', minutes: 1 })
      )
    );
    expect([...out]).toEqual(['would run: rm -rf /', { code: 0, used: { peak: 0, cpu: 0 } }]);
  });
});
