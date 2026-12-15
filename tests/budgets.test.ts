import { Effect } from 'effect';
import { expect, it, onTestFinished, vi } from 'vitest';
import budgets from '../src/plugins/budgets.ts';
import { engine } from '../src/requests.ts';
import { makePluginFiles, readPlugins } from '../src/plugin.ts';
import { callAs, makeTestHookContext, tmp } from './kit.ts';
import { Store } from '../src/store.ts';
import { runAdmission } from '../src/run/settle.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { fresh, graph, services, world } from './world.ts';

it('rejects invalid instance names in budget settings', async () => {
  await expect(
    readPlugins([budgets], {
      budgets: { instances: { '../bad': { dailyUsd: 1, weeklyUsd: 2 } } },
    })
  ).rejects.toThrow('../bad');
});

it('holds admission on missing and exhausted shared measures, then rechecks a raised budget', async () => {
  const where = world();
  const context = services(where, []);
  const hosted = makeWatchHost();
  const instance = 'budget-live';
  await hosted.serve({
    name: instance,
    repo: graph.repo,
    every: 5,
    tracker: 'folder',
    data: where.data,
    graph,
    drive: async () => [],
  });
  onTestFinished(() => hosted.stop());
  const first = fresh();
  const second = { ...fresh(), id: 'run-8' };
  await context.run(Effect.flatMap(Store, store => Effect.all([store.put(first), store.put(second)])));
  const at = new Date().toISOString();
  await context.run(
    Effect.flatMap(Store, store =>
      Effect.all([
        store.trace(first.id, { at, step: first.step, sessionEvent: { type: 'usage', input: 0, output: 0, usd: 2 } }),
        store.trace(second.id, { at, step: second.step, sessionEvent: { type: 'usage', input: 0, output: 0, usd: 3 } }),
      ])
    )
  );
  const call = callAs('budgets');
  await call(engine.setWatch, {
    instance,
    key: 'daily',
    when: { measure: { op: 'published', plugin: 'budgets', key: 'dailyUsd' }, comparison: 'atLeast', value: 5 },
    action: { kind: 'command', command: 'session.wait', why: 'Daily budget reached' },
  });
  const unknown = await context.run(runAdmission(graph, first));
  expect(unknown.why).toContain('unavailable');
  const host = {
    ...makeTestHookContext({ instances: { [instance]: { dailyUsd: 5, weeklyUsd: 9 } } }),
    files: makePluginFiles(where.data, 'budgets'),
    call,
  };
  const source = { name: instance, repo: graph.repo, every: 5, data: where.data, on: {} };
  try {
    await budgets.on!.instances!({ instances: [source] }, host);
    const equal = await context.run(runAdmission(graph, unknown.run));
    expect(equal.why).toContain('Daily budget reached');
    const raised = { ...host, settings: { instances: { [instance]: { dailyUsd: 6, weeklyUsd: 9 } } } };
    await budgets.on!.instances!({ instances: [source] }, raised);
    const allowed = await context.run(runAdmission(graph, equal.run));
    expect(allowed.why).toBeUndefined();
  } finally {
    await budgets.on!.instances!({ instances: [] }, host);
  }
});

it('replays a configured instance and renews independent daily and weekly gates', async () => {
  const dir = tmp('budget-plugin');
  const settings = { instances: { alpha: { dailyUsd: 5, weeklyUsd: 9, timezone: 'UTC' } } };
  const calls: { tag: string; input: unknown }[] = [];
  const logs: string[] = [];
  let unavailable = false;
  const at = new Date().toISOString();
  const samples = [
    { run: 'a', record: 'trace' as const, offset: 1, at, usd: 2 },
    { run: 'b', record: 'trace' as const, offset: 1, at, usd: 3 },
  ];
  const through = { a: { trace: 1, checks: 0 }, b: { trace: 1, checks: 0 } };
  const call = (async (request: { _tag: string }, input: unknown) => {
    calls.push({ tag: request._tag, input });
    if (request === engine.readUsage) {
      if (unavailable) throw new Error('unavailable');
      return { samples, through };
    }
    if (request === engine.listWatches)
      return [
        { key: 'daily', revision: 'old' },
        { key: 'unrelated', revision: 'keep' },
      ];
    if (request === engine.removeWatch) return { removed: true };
    return { revision: 'r' };
  }) as ReturnType<typeof makeTestHookContext>['call'];
  const host = {
    ...makeTestHookContext(settings),
    files: makePluginFiles(dir, 'budgets'),
    call,
    log: (line: string) => void logs.push(line),
  };
  const plugin = budgets;
  const instance = { name: 'alpha', repo: 'o/r', every: 1, data: dir, on: {} };
  try {
    await plugin.on!.instances!({ instances: [instance, { ...instance, name: 'other' }] }, host);
    expect(calls.filter(call => call.tag === engine.removeWatch._tag).map(call => call.input)).toEqual([
      { instance: 'other', key: 'daily', revision: 'old' },
    ]);
    expect(calls.filter(call => call.tag === engine.setWatch._tag).map(call => call.input)).toEqual([
      expect.objectContaining({ instance: 'alpha', key: 'daily' }),
      expect.objectContaining({ instance: 'alpha', key: 'weekly' }),
    ]);
    expect(calls.filter(call => call.tag === engine.setMeasure._tag).map(call => call.input)).toEqual([
      expect.objectContaining({ instance: 'alpha', key: 'dailyUsd', value: 5, through, validForMs: 30_000 }),
      expect.objectContaining({ instance: 'alpha', key: 'weeklyUsd', value: 5, through, validForMs: 30_000 }),
    ]);
    unavailable = true;
    await vi.waitFor(() => expect(logs).toEqual(['budget refresh failed; retrying']), { timeout: 5_000 });
    unavailable = false;
    await vi.waitFor(() => expect(calls.filter(call => call.tag === engine.setMeasure._tag)).toHaveLength(4), {
      timeout: 5_000,
    });
  } finally {
    await plugin.on!.instances!({ instances: [] }, host);
  }
});

it('keeps renewing the other instances while one has unpriced usage', async () => {
  const dir = tmp('budget-unpriced-plugin');
  const budget = { dailyUsd: 5, weeklyUsd: 9, timezone: 'UTC' as const };
  const settings = { instances: { alpha: budget, beta: budget } };
  const measured: string[] = [];
  let unpriced = false;
  const at = new Date().toISOString();
  const call = (async (request: { _tag: string }, input: { instance: string }) => {
    if (request === engine.readUsage) {
      const priced = { run: 'a', record: 'trace' as const, offset: 1, at, usd: 1 };
      if (!(unpriced && input.instance === 'alpha'))
        return { samples: [priced], through: { a: { trace: 1, checks: 0 } } };
      return {
        samples: [priced, { ...priced, offset: 2, unpriced: 'model' }],
        through: { a: { trace: 2, checks: 0 } },
      };
    }
    if (request === engine.listWatches) return [];
    if (request === engine.setMeasure) measured.push(input.instance);
    return { revision: 'r' };
  }) as ReturnType<typeof makeTestHookContext>['call'];
  const host = { ...makeTestHookContext(settings), files: makePluginFiles(dir, 'budgets'), call, log: () => {} };
  const instance = { name: 'alpha', repo: 'o/r', every: 1, data: dir, on: {} };
  try {
    await budgets.on!.instances!({ instances: [instance, { ...instance, name: 'beta' }] }, host);
    await vi.waitFor(() => expect(measured).toContain('beta'), { timeout: 5_000 });
    unpriced = true;
    measured.length = 0;
    await vi.waitFor(() => expect(measured).toContain('beta'), { timeout: 5_000 });
  } finally {
    await budgets.on!.instances!({ instances: [] }, host);
  }
});
