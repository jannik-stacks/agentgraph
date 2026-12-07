import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { syncBudget } from '../src/plugins/budgets/state.ts';
import { tmp } from './kit.ts';

const ignorePublication = async () => {};

it('aggregates two runs once across UTC day and week boundaries after a state reload', async () => {
  const dir = tmp('budget-periods');
  const samples = [
    { run: 'a', record: 'trace' as const, offset: 1, at: '2026-12-06T23:59:59Z', usd: 2 },
    { run: 'b', record: 'trace' as const, offset: 1, at: '2026-12-07T00:00:00Z', usd: 3 },
    { run: 'a', record: 'checks' as const, offset: 1, at: '2026-12-07T00:01:00Z', usd: 1 },
  ];
  const through = { a: { trace: 1, checks: 1 }, b: { trace: 1, checks: 0 } };
  const read = async () => ({ samples, through });
  const values: number[] = [];
  const publish = async (_: string, value: number) => void values.push(value);
  for (const at of ['2026-12-06T23:59:59Z', '2026-12-07T00:01:00Z', '2026-12-08T00:00:00Z'])
    await syncBudget(dir, 'demo', new Date(at), read, publish);
  expect(values).toEqual([2, 2, 4, 4, 0, 4]);
  await expect(syncBudget(dir, 'demo', new Date(), read, publish, 'America/New_York')).rejects.toThrow(
    'unsupported budget timezone'
  );
});

it('saves replay state before publishing and resumes it after a failed publish', async () => {
  const dir = tmp('budget-replay');
  const seen: unknown[] = [];
  const through = { a: { trace: 1, checks: 0 }, b: { trace: 1, checks: 0 } };
  const samples = [
    { run: 'a', record: 'trace' as const, offset: 1, at: '2026-12-07T10:00:00Z', usd: 2 },
    { run: 'b', record: 'trace' as const, offset: 1, at: '2026-12-07T10:00:00Z', usd: 3 },
  ];
  const read = async (after: unknown) => (seen.push(after), { samples, through });
  let failing = true;
  const publish = async (key: string, value: number) => {
    seen.push([key, value]);
    if (failing) throw new Error('unavailable');
  };
  await expect(syncBudget(dir, 'demo', new Date('2026-12-07T12:00:00Z'), read, publish)).rejects.toThrow('unavailable');
  const script = `import { syncBudget } from ${JSON.stringify(new URL('../src/plugins/budgets/state.ts', import.meta.url).href)};
const state = await syncBudget(${JSON.stringify(dir)}, 'demo', new Date('2026-12-07T12:00:00Z'), async () => ({ samples: ${JSON.stringify(samples)}, through: ${JSON.stringify(through)} }), async () => {});
console.log(JSON.stringify(state));`;
  const restarted = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  expect([restarted.status, JSON.parse(restarted.stdout)]).toEqual([0, { through, days: { '2026-12-07': 5 } }]);
  failing = false;
  await syncBudget(dir, 'demo', new Date('2026-12-08T00:00:00Z'), read, publish);
  expect(seen).toEqual([{}, ['dailyUsd', 5], through, ['dailyUsd', 0], ['weeklyUsd', 5]]);
});

it('serializes overlapping updates to one instance', async () => {
  const dir = tmp('budget-concurrent');
  const through = { a: { trace: 1, checks: 0 } };
  const sample = { run: 'a', record: 'trace' as const, offset: 1, at: '2026-12-07T10:00:00Z', usd: 2 };
  const read = async () => ({ samples: [sample], through });
  const published: number[] = [];
  const publish = async (_: string, value: number) => void published.push(value);
  const now = new Date('2026-12-07T11:00:00Z');
  await Promise.all([syncBudget(dir, 'demo', now, read, publish), syncBudget(dir, 'demo', now, read, publish)]);
  expect(published).toEqual([2, 2, 2, 2]);
});

it('rebuilds the same totals when startup selects another plugin storage directory', async () => {
  const first = tmp('budget-owner-a');
  const second = tmp('budget-owner-b');
  const through = { a: { trace: 2, checks: 0 }, b: { trace: 1, checks: 0 } };
  const samples = [
    { run: 'a', record: 'trace' as const, offset: 2, at: '2026-12-07T10:00:00Z', usd: 2 },
    { run: 'b', record: 'trace' as const, offset: 1, at: '2026-12-07T10:00:00Z', usd: 3 },
  ];
  const after: unknown[] = [];
  const read = async (cursor: unknown) => (after.push(cursor), { samples, through });
  const totals: number[] = [];
  const publish = async (_: string, value: number) => void totals.push(value);
  const now = new Date('2026-12-07T11:00:00Z');
  const one = await syncBudget(first, 'alpha', now, read, publish);
  const two = await syncBudget(second, 'alpha', now, read, publish);
  expect([one, two, after, totals, readdirSync(first).length, readdirSync(second).length]).toEqual([
    { through, days: { '2026-12-07': 5 } },
    { through, days: { '2026-12-07': 5 } },
    [{}, {}],
    [5, 5, 5, 5],
    1,
    1,
  ]);
});

it('does not advance or publish when a usage sample is unpriced', async () => {
  const dir = tmp('budget-unpriced');
  const through = { a: { trace: 1, checks: 0 } };
  const sample = { run: 'a', record: 'trace' as const, offset: 1, at: '2026-12-07T10:00:00Z', usd: 0 };
  const published: number[] = [];
  const publish = async (_: string, value: number) => void published.push(value);
  const now = new Date('2026-12-07T11:00:00Z');
  await expect(
    syncBudget(dir, 'demo', now, async () => ({ samples: [{ ...sample, unpriced: 'model' }], through }), publish)
  ).rejects.toThrow('usage has no price');
  expect(published).toEqual([]);
  const cursors: unknown[] = [];
  await syncBudget(
    dir,
    'demo',
    now,
    async after => {
      cursors.push(after);
      return { samples: [{ ...sample, usd: 2 }], through };
    },
    publish
  );
  expect([cursors, published]).toEqual([[{}], [2, 2]]);
});

it('refuses incomplete or backwards cursor boundaries', async () => {
  const dir = tmp('budget-cursor');
  const sample = { run: 'a', record: 'trace' as const, offset: 2, at: '2026-12-07T00:00:00Z', usd: 1 };
  const now = new Date('2026-12-07T12:00:00Z');
  const through = { a: { trace: 2, checks: 0 } };
  await syncBudget(dir, 'demo', now, async () => ({ samples: [sample], through }), ignorePublication);
  await expect(
    syncBudget(
      dir,
      'demo',
      now,
      async () => ({ samples: [], through: { a: { trace: 1, checks: 0 } } }),
      ignorePublication
    )
  ).rejects.toThrow('usage cursor moved backwards');
  await expect(
    syncBudget(
      dir,
      'other',
      now,
      async () => ({ samples: [sample], through: { a: { trace: 1, checks: 0 } } }),
      ignorePublication
    )
  ).rejects.toThrow('usage exceeds its cursor');
  await expect(
    syncBudget(
      dir,
      'demo',
      now,
      async () => ({ samples: [{ ...sample, offset: 3, usd: Infinity }], through: { a: { trace: 3, checks: 0 } } }),
      ignorePublication
    )
  ).rejects.toThrow();
  await expect(
    syncBudget(
      dir,
      'demo',
      now,
      async () => ({
        samples: [{ ...sample, offset: 3, usd: 0, unpriced: 'model' }],
        through: { a: { trace: 3, checks: 0 } },
      }),
      ignorePublication
    )
  ).rejects.toThrow('usage has no price');
});
