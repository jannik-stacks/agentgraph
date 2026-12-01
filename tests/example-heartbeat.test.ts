import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Event } from '../src/event.ts';
import { readPlugins } from '../src/plugin.ts';

afterEach(() => vi.restoreAllMocks());

describe('the heartbeat example', () => {
  it('delivers a trigger on each due time, stepping from the last due time and not from when it woke', async () => {
    const t0 = Date.parse('2026-12-01T00:00:00.000Z');
    const origin = performance.now();
    const read: number[] = [];
    vi.spyOn(Date, 'now').mockImplementation(() => read[read.push(t0 + Math.round(performance.now() - origin)) - 1]!);
    const registry = await readPlugins(
      [],
      { './heartbeat.ts': {} },
      { dir: join(import.meta.dirname, '../examples/plugins') }
    );
    const on = {
      fast: { heartbeat: { minutes: 0.001, issue: 3 } },
      hourly: { heartbeat: { minutes: 60, issue: 4 } },
      quiet: {},
    };
    const delivered: Event[] = [];
    const before = read.length;
    const stop = await registry.watches.heartbeat!({
      data: '',
      env: {},
      readInstances: async () => [{ name: 'a', on }] as never,
      deliver: async ({ events }: { events: readonly Event[] }) => (
        delivered.push(...events),
        { added: 1, dropped: 0 }
      ),
    } as never);
    await expect.poll(() => delivered.length).toBeGreaterThanOrEqual(2);
    await stop();
    const start = read[before]!;
    const trigger = { workflow: 'fast', key: 'heartbeat' };
    expect(delivered.slice(0, 2).map(event => [event.issue, event.at, event.trigger])).toEqual([
      [3, new Date(start + 60).toISOString(), trigger],
      [3, new Date(start + 120).toISOString(), trigger],
    ]);
  });
});
