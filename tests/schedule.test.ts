import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { readPlugins } from '../src/plugin.ts';
import { readInbox } from '../src/run/inbox.ts';
import { scanInbox } from '../src/run/scan.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { Store } from '../src/store.ts';
import { reply, start } from './fixtures.ts';
import { makeTestHookContext, serveModule, tmp } from './kit.ts';
import { small } from './tick-fixtures.ts';
import { services, world } from './world.ts';

it('starts a run when the schedule plugin delivers a slot from its own clock', async () => {
  const where = world();
  const registry = await readPlugins([serveModule(new URL('./fixtures/remote/schedule-clock.ts', import.meta.url))]);
  const host = { data: tmp('schedule'), env: {} };
  const nightly = { ...small.workflows.issue!, name: 'nightly', on: { schedule: { every: '30m', issue: 7 } } };
  const graph = {
    ...small,
    workflows: { nightly },
    registry: { ...small.registry, triggers: { ...small.registry.triggers, ...registry.triggers } },
  };
  const watching = makeWatchHost();
  await watching.serve({
    name: 'a',
    repo: 'acme/app',
    every: 5,
    data: where.data,
    graph,
    tracker: 'folder',
    watches: { schedule: more => registry.watches.schedule!({ ...host, ...more }) },
    readEvents: async () => [],
    lap: () => {},
    sweep: () => {},
  });
  const { tool, context } = registry.tools.advance!;
  const advance = (minutes: number) =>
    tool.execute!(
      { minutes },
      {
        toolCallId: 'advance',
        messages: [],
        context: { ...makeTestHookContext(), ...context(host) } as never,
      }
    );
  await advance(29);
  expect(readInbox(where.data).pending).toEqual([]);
  await advance(1);
  await vi.waitFor(() => expect(readInbox(where.data).pending).toHaveLength(1));
  const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Which greeting?' })]]);
  await run(scanInbox(graph, where.data, undefined, new Map()));
  const runs = await run(Effect.flatMap(Store, s => s.list({ issue: 7 })));
  await watching.stop();
  expect([readInbox(where.data).pending, runs.map(r => r.workflow), registry.triggers.schedule?.plugin]).toEqual([
    [],
    ['nightly'],
    'schedule',
  ]);
});
