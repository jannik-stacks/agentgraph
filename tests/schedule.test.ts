import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Schema } from 'effect';
import { expect, it, vi } from 'vitest';
import { definePlugin, readDataDir, readPlugins, Refused, repeatPass } from '../src/plugin.ts';
import schedule from '../src/plugins/schedule.ts';
import { makeProcessArgs } from '../src/serve.ts';
import { Advance } from './fixtures/clock/advance.ts';
import { readInbox } from '../src/run/inbox.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { Store } from '../src/store.ts';
import ticker from './fixtures/remote/ticker.ts';
import { makeRun, tmp, makeIssueSubject, defineFakeEngine } from './kit.ts';
import { small } from './tick-fixtures.ts';
import { services, world } from './world.ts';

const clock = new URL('./fixtures/clock/', import.meta.url).pathname;

it('starts a run through startRun when a slot of its own clock comes due and holds slots while it runs', async () => {
  const where = world();
  rmSync(join(Effect.runSync(readDataDir), 'plugins', 'schedule'), { recursive: true, force: true });
  const registry = await readPlugins(
    [],
    { './schedule.ts': { container: true } },
    { dir: clock, launch: makeProcessArgs }
  );
  const host = { data: tmp('schedule'), env: {} };
  const advance = (minutes: number) =>
    registry.openRequests('engine', host, new AbortController().signal).call(Advance, { minutes });
  const nightly = { ...small.workflows.issue!, name: 'nightly', on: { schedule: { every: '30m', issue: 7 } } };
  const graph = {
    ...small,
    workflows: { nightly },
    registry: { ...small.registry, triggers: { ...small.registry.triggers, ...registry.triggers } },
  };
  const { run } = services(where, []);
  const listRuns = () => run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })));
  const watching = makeWatchHost();
  await watching.serve({
    name: 'a',
    repo: 'acme/app',
    every: 5,
    data: where.data,
    graph,
    tracker: 'folder',
    instancesChanged: { schedule: more => registry.instancesChanged.schedule!({ ...host, ...more }) },
    readEvents: async () => [],
    drive: instruction => run(runInstruction(graph, instruction, undefined, true)),
    lap: () => {},
    sweep: () => {},
  });
  await advance(29);
  expect(await listRuns()).toEqual([]);
  await advance(1);
  await vi.waitFor(async () =>
    expect((await listRuns()).map(r => [r.workflow, r.parent])).toEqual([['nightly', 'schedule']])
  );
  await advance(60);
  const [first] = await listRuns();
  expect(await listRuns()).toHaveLength(1);
  await run(
    runInstruction(graph, {
      verb: 'stop',
      run: first!.id,
      input: { why: 'done' },
      id: 'stop',
      at: new Date().toISOString(),
      source: { origin: 'cli', actor: 'me', trusted: true },
    })
  );
  await advance(1);
  await vi.waitFor(async () => expect(await listRuns()).toHaveLength(2));
  await watching.stop();
  expect(readInbox(where.data).pending).toEqual([]);
});

it('opens only the settings key of an instances.changed hook', async () => {
  const seen: unknown[] = [];
  const waits = definePlugin({
    name: 'waits',
    keys: { waits: Schema.Struct({ every: Schema.String }) },
    hooks: { 'instances.changed': async ({ instances }, { keys }) => void seen.push(keys.waits.every, instances) },
  });
  const registry = await readPlugins([waits], { waits: { every: '5m' } });
  await registry.instancesChanged.waits!({ data: tmp('waits'), env: {}, instances: [] });
  expect(seen).toEqual(['5m', []]);
});

it('runs a pass before it returns and stops the loop on an empty list', async () => {
  const registry = await readPlugins([ticker]);
  const data = tmp('ticker');
  const instances = [{ name: 'a', repo: 'o/r', every: 5, data: 'data', on: {} }];
  await registry.instancesChanged.ticker!({ data, env: {}, instances });
  expect(JSON.parse(readFileSync(join(data, 'plugins/ticker/ticked'), 'utf8')).instances).toEqual(instances);
  await registry.instancesChanged.ticker!({ data, env: {}, instances: [] });
  expect(readFileSync(join(data, 'plugins/ticker/stopped'), 'utf8')).toBe('true');
});

it('stops a loop only after its running pass ended', async () => {
  const passing = Promise.withResolvers<void>();
  const order: string[] = [];
  let passes = 0;
  await repeatPass('slow', true, async () => (passes++ && (await passing.promise, order.push('pass')), 0));
  await vi.waitFor(() => expect(passes).toBe(2));
  const stopped = repeatPass('slow', false, async () => 0).then(() => order.push('stopped'));
  passing.resolve();
  await stopped;
  expect([order, passes]).toEqual([['pass', 'stopped'], 2]);
});

it.each([
  ['starts a slot it missed across a restart', [], 1, 0],
  ['skips a slot a run already took after a lost reply', ['after'], 0, 0],
  ['keeps a refused slot due', [], 1, -1],
] as const)('%s', async (_, taken, starts, kept) => {
  const data = tmp('slots');
  const every = 30 * 60_000;
  const due = Math.floor(Date.now() / every) * every;
  mkdirSync(join(data, 'plugins', 'schedule'), { recursive: true });
  writeFileSync(join(data, 'plugins', 'schedule', 'slots.json'), JSON.stringify({ 'a/nightly': due - every }));
  const run = makeRun({ id: 'r', subject: makeIssueSubject(7), started: new Date(due + 1).toISOString() });
  const started: unknown[] = [];
  defineFakeEngine({
    startRun: (payload: unknown) => {
      started.push(payload);
      if (kept) throw new Refused({ reason: 'a live run holds #7' });
      return run;
    },
    listRuns: () => taken.map(() => run),
  });
  const registry = await readPlugins([schedule]);
  const instances = [
    {
      name: 'a',
      repo: 'o/r',
      every: 5,
      data: 'data',
      on: { nightly: { schedule: { every: '30m', issue: 7 } }, other: {} },
    },
  ];
  await registry.instancesChanged.schedule!({ data, env: {}, instances });
  await registry.instancesChanged.schedule!({ data, env: {}, instances: [] });
  const slots = JSON.parse(readFileSync(join(data, 'plugins', 'schedule', 'slots.json'), 'utf8'));
  expect([slots, started.length]).toEqual([{ 'a/nightly': due + kept * every }, starts]);
});

it('keeps a first slot across a restart before any start', async () => {
  const data = tmp('first');
  const registry = await readPlugins([schedule]);
  const instances = [
    { name: 'a', repo: 'o/r', every: 5, data: 'data', on: { nightly: { schedule: { every: '30m', issue: 7 } } } },
  ];
  await registry.instancesChanged.schedule!({ data, env: {}, instances });
  await registry.instancesChanged.schedule!({ data, env: {}, instances: [] });
  const slots = JSON.parse(readFileSync(join(data, 'plugins', 'schedule', 'slots.json'), 'utf8'));
  expect(slots['a/nightly']).toBeLessThanOrEqual(Date.now());
});
