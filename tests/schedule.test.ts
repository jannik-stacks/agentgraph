import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { expect, it, vi } from 'vitest';
import { definePlugin, readPlugins } from '../src/plugin.ts';
import { makeWatch } from '../src/define.ts';
import { makeProcessArgs } from '../src/serve.ts';
import { Advance } from './fixtures/clock/advance.ts';
import { readInbox } from '../src/run/inbox.ts';
import { scanInbox } from '../src/run/scan.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { Store } from '../src/store.ts';
import { reply, start } from './fixtures.ts';
import ticker from './fixtures/remote/ticker.ts';
import { makeTestHookContext, tmp, makeIssueSubject } from './kit.ts';
import { small } from './tick-fixtures.ts';
import { services, world } from './world.ts';

const clock = new URL('./fixtures/clock/', import.meta.url).pathname;

it('starts a run when the schedule plugin delivers a slot from its own clock', async () => {
  const where = world();
  const registry = await readPlugins(
    [],
    { './schedule.ts': { container: true } },
    { dir: clock, launch: makeProcessArgs }
  );
  const host = { data: tmp('schedule'), env: {} };
  const advance = (minutes: number) =>
    registry.openRequests('engine', host, new AbortController().signal).need('clock.advance', { minutes }, Advance);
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

const event = { id: 'tick', issue: 7, kind: 'trigger' as const, actor: 'ticker', bot: true, trusted: true, at: '' };
const watchHost = (deliver: (delivery: unknown) => unknown, lines: string[] = []) => {
  const controller = new AbortController();
  const host = {
    ...makeTestHookContext(),
    signal: controller.signal,
    log: (line: string) => lines.push(line),
    deliver: async (delivery: unknown) => (deliver(delivery), { added: 1, dropped: 0 }),
  };
  return { host, stop: (watching: () => Promise<unknown>) => (controller.abort(), watching()) };
};

it('restarts a stream after an invalid item or a failed delivery, and closes each one', async () => {
  const lines: string[] = [];
  const delivered: unknown[] = [];
  let round = 0;
  const { host, stop } = watchHost(delivery => {
    if (delivered.push(delivery) === 1) throw new Error('inbox full');
  }, lines);
  const watching = await makeWatch(
    definePlugin({
      name: 'ticker',
      hooks: {
        async *events(_, { signal }) {
          const mine = ++round;
          try {
            yield { instance: 'a', event: { ...event, issue: mine - 1 } };
            await new Promise(resolve => signal.addEventListener('abort', resolve));
          } finally {
            lines.push(`finally ${mine}`);
          }
        },
      },
    }).on!.events!
  )(host);
  await vi.waitFor(() => expect(delivered).toHaveLength(2));
  await stop(watching);
  expect([delivered, lines.map(line => line.replace(/ in \d+ ms: .*/s, ''))]).toEqual([
    [
      { instance: 'a', events: [{ ...event, issue: 1 }] },
      { instance: 'a', events: [{ ...event, issue: 2 }] },
    ],
    ['finally 1', 'events failed, restarting', 'finally 2', 'events failed, restarting', 'finally 3'],
  ]);
});

it('aborts a request a stream waits on when the watch stops, and opens its settings key', async () => {
  const Wait = Rpc.make('test.wait', { success: Schema.Boolean });
  const seen: unknown[] = [];
  const waiter = definePlugin({
    name: 'waiter',
    handles: [Wait],
    hooks: {
      'test.wait': async (_, { signal }) => {
        await new Promise(resolve => signal.addEventListener('abort', resolve));
        return signal.aborted;
      },
    },
  });
  const waits = definePlugin({
    name: 'waits',
    keys: { waits: Schema.Struct({ every: Schema.String }) },
    needs: { wait: Wait },
    hooks: {
      async *events(_, { keys, needs }) {
        seen.push(keys.waits.every);
        seen.push(await needs.wait());
        yield* [];
      },
    },
  });
  const registry = await readPlugins([waiter, waits], { waits: { every: '5m' } });
  const stop = await registry.watches.waits!({
    data: tmp('waits'),
    env: {},
    readInstances: async () => [],
    deliver: async () => ({ added: 0, dropped: 0 }),
  });
  await vi.waitFor(() => expect(seen).toEqual(['5m']));
  await stop();
  expect(seen).toEqual(['5m', true]);
});

it('sends each item of a stream and closes the stream when the watch stops', async () => {
  const registry = await readPlugins([ticker]);
  const data = tmp('ticker');
  const delivered: unknown[] = [];
  const stop = await registry.watches.ticker!({
    data,
    env: {},
    readInstances: async () => [],
    deliver: async delivery => (delivered.push(delivery), { added: 1, dropped: 0 }),
  });
  await vi.waitFor(() => expect(delivered).toHaveLength(1), { timeout: 20_000 });
  await stop();
  await vi.waitFor(() => expect(readFileSync(join(data, 'plugins/ticker/stopped'), 'utf8')).toBe('true'), {
    timeout: 20_000,
  });
  expect(delivered).toMatchObject([{ instance: 'a', events: [{ id: 'tick', issue: 7, kind: 'trigger' }] }]);
});
