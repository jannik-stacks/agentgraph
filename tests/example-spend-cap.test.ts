import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeDispatch } from '../src/dispatch.ts';
import { type HookContext, readPlugins } from '../src/plugin.ts';
import { spendMeasures } from '../src/result.ts';
import { makeRun, makeTestHookContext, tmp } from './kit.ts';

const check = async (usd: number) => {
  const dir = join(import.meta.dirname, '../examples/plugins');
  const registry = await readPlugins([], { './spend-cap.ts': {} }, { dir });
  const binding = { caller: 'engine', subject: { plugin: 'tracker', id: '7' }, operation: 'session' };
  const context = makeDispatch(registry, plugin => ({
    ...makeTestHookContext(),
    ...registry.contexts[plugin]!({ data: tmp('spend-cap'), env: {} }),
    key: { usd: 0.5 },
  }))('spend-cap', binding) as HookContext<unknown>;
  return registry.hooks[0]!.session!({ spend: { usd }, minutes: 30, run: makeRun() }, context);
};

describe('the spend-cap example', () => {
  it('stops the run once spend passes the cap and watches the total until then', async () => {
    expect(await check(0.6)).toEqual({ call: { verb: 'stop', input: { why: 'Spent $0.6, over the $0.5 cap.' } } });
    expect(await check(0.3)).toEqual({
      watch: { measures: spendMeasures, pass: { properties: { usd: { maximum: 0.5 } } } },
    });
  });
});
