import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { definePlugin, readPlugins } from '../src/plugin.ts';
import { readInbox } from '../src/run/inbox.ts';
import { scanInbox } from '../src/run/scan.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { Store } from '../src/store.ts';
import { reply, start } from './fixtures.ts';
import { makeTestHookContext, serveModule, tmp, makeIssueSubject } from './kit.ts';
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
  const runs = await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })));
  await watching.stop();
  expect([readInbox(where.data).pending, runs.map(r => r.workflow), registry.triggers.schedule?.plugin]).toEqual([
    [],
    ['nightly'],
    'schedule',
  ]);
});

it('ends a stream hook on stop and checks each yielded value against the events schema', async () => {
  const lines: string[] = [];
  const delivered: unknown[] = [];
  const event = { id: 'tick', issue: 7, kind: 'trigger' as const, actor: 'ticker', bot: true, trusted: true, at: '' };
  const stream = (issues: number[]) =>
    definePlugin({
      name: 'ticker',
      hooks: {
        async *events(_, { signal }) {
          try {
            for (const issue of issues) yield { instance: 'a', event: { ...event, issue } };
            await new Promise(resolve => signal.addEventListener('abort', resolve));
          } finally {
            lines.push(`finally ${signal.aborted}`);
          }
        },
      },
    }).watch!({
      files: { dir: '/unused' },
      log: line => lines.push(line),
      handled: [],
      need: async () => undefined,
      readInstances: async () => [],
      deliver: async delivery => delivered.push(delivery),
    });
  const stops = [await stream([7]), await stream([7, 0])];
  await vi.waitFor(() => expect(delivered).toHaveLength(2));
  for (const stop of stops) await stop();
  expect([delivered, lines.map(line => line.split('\n')[0])]).toEqual([
    [
      { instance: 'a', events: [{ ...event, issue: 7 }] },
      { instance: 'a', events: [{ ...event, issue: 7 }] },
    ],
    [expect.stringMatching(/^events ended: /), 'finally true', 'finally true'],
  ]);
});

it('sends each item of a served stream and closes the stream when the watch stops', async () => {
  const registry = await readPlugins([serveModule(new URL('./fixtures/remote/ticker.ts', import.meta.url))]);
  const data = tmp('ticker');
  const delivered: unknown[] = [];
  const stop = await registry.watches.ticker!({
    data,
    env: {},
    readInstances: async () => [],
    deliver: async delivery => (delivered.push(delivery), { added: 1, dropped: 0 }),
  });
  await vi.waitFor(() => expect(delivered).toHaveLength(1));
  await stop();
  await vi.waitFor(() => expect(readFileSync(join(data, 'plugins/ticker/stopped'), 'utf8')).toBe('true'));
  expect(delivered).toMatchObject([{ instance: 'a', events: [{ id: 'tick', issue: 7, kind: 'trigger' }] }]);
});
