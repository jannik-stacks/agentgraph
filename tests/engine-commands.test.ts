import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Stream } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { readDataDir, readPlugins } from '../src/plugin.ts';
import { makeProcessArgs } from '../src/serve.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { syncIssue } from '../src/run/sync.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { Store } from '../src/store.ts';
import commander from './fixtures/remote/commander.ts';
import { small } from './tick-fixtures.ts';
import { services, world } from './world.ts';

const dir = new URL('./fixtures/remote/', import.meta.url).pathname;
const data = Effect.runSync(readDataDir);

describe('engine commands', () => {
  it.each([
    ['in process', () => readPlugins([commander])],
    ['served', () => readPlugins([], { './commander.ts': { container: true } }, { dir, launch: makeProcessArgs })],
  ])(
    'start, tell, read, list and stop a run from a watch %s',
    async (_, load) => {
      const where = world();
      const host = { data, env: {} };
      rmSync(join(data, 'plugins', 'commander'), { recursive: true, force: true });
      const registry = await load();
      const { run } = services(where, []);
      let sweeps = 0;
      const watching = makeWatchHost();
      await watching.serve({
        name: 'a',
        repo: 'acme/app',
        every: 5,
        data: where.data,
        graph: small,
        tracker: 'folder',
        watches: { commander: more => registry.watches.commander!({ ...host, ...more }) },
        readEvents: async () => [],
        drive: instruction => run(runInstruction(small, instruction, undefined, true)),
        lap: () => {},
        sweep: () => void sweeps++,
      });
      const path = join(host.data, 'plugins', 'commander', 'result.json');
      await vi.waitFor(() => readFileSync(path), { timeout: 20_000 });
      await watching.stop();
      const result = JSON.parse(readFileSync(path, 'utf8'));
      const { id } = result.started;
      await run(syncIssue(small, { issue: 7, marked: true }));
      const stored = await run(Effect.flatMap(Store, s => s.get(id)));
      const calls = await run(
        Effect.flatMap(Store, s => Stream.runCollect(s.read(id))).pipe(
          Effect.map(lines => lines.flatMap(t => ('call' in t ? [[t.call.verb, t.call.source.actor]] : [])))
        )
      );
      expect([result, sweeps, stored?.status, calls]).toEqual([
        {
          started: expect.objectContaining({ workflow: 'issue', parent: 'commander', status: 'running' }),
          read: id,
          listed: [id],
          told: id,
          missing: 'no run nope',
        },
        3,
        'stopped',
        [
          ['start', 'commander'],
          ['answer', 'commander'],
          ['stop', 'commander'],
        ],
      ]);
    },
    30_000
  );
});
