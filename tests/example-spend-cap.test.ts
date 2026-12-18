import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeDispatch } from '../src/dispatch.ts';
import { readPlugins } from '../src/plugin.ts';
import { spendMeasures } from '../src/result.ts';
import { makeRun, makeTestHookContext, tmp } from './kit.ts';

const check = async (spend: { usd: number; input: number; output: number }, key: Record<string, number>) => {
  const dir = join(import.meta.dirname, '../examples/plugins');
  const registry = await readPlugins([], { './spend-cap.ts': {} }, { dir });
  const binding = { caller: 'engine', subject: { plugin: 'tracker', id: '7' }, operation: 'session' };
  const context = makeDispatch(registry, plugin => ({
    ...makeTestHookContext(),
    ...registry.contexts[plugin]!({ data: tmp('spend-cap'), env: {} }),
    key,
  }))('spend-cap', binding) as never;
  return registry.hooks.find(h => h.plugin === 'spend-cap')!.session!(
    { spend, minutes: 30, run: makeRun({ id: 'run-7' }) },
    context
  );
};

describe('the spend-cap example', () => {
  it('stops the run once spend passes the cap and watches the total until then', async () => {
    const cap = { usd: 0.5 };
    expect(await check({ usd: 0.6, input: 0, output: 0 }, cap)).toEqual({
      call: { verb: 'stop', input: { why: 'Spent 0.6 usd, over the cap of 0.5.' }, reason: 'budget' },
    });
    expect(await check({ usd: 0.3, input: 0, output: 0 }, cap)).toEqual({
      watch: { measures: spendMeasures, pass: { properties: { usd: { maximum: 0.5 } } } },
    });
  });

  it('caps input and output tokens next to usd', async () => {
    const caps = { usd: 5, input: 100_000, output: 2000 };
    expect(await check({ usd: 1, input: 50_000, output: 2500 }, caps)).toEqual({
      call: { verb: 'stop', input: { why: 'Spent 2500 output, over the cap of 2000.' }, reason: 'budget' },
    });
    expect(await check({ usd: 1, input: 50_000, output: 1500 }, caps)).toEqual({
      watch: {
        measures: spendMeasures,
        pass: { properties: { usd: { maximum: 5 }, input: { maximum: 100_000 }, output: { maximum: 2000 } } },
      },
    });
  });
});
