import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readPlugins } from '../src/plugin.ts';
import { makeIssueSubject, makeRun, defineFakeEngine, tmp } from './kit.ts';

describe('the heartbeat example', () => {
  it('starts a run on each due time of a workflow that lists it', async () => {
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
    const started: unknown[] = [];
    defineFakeEngine({
      startRun: (input: { subject: string }) => (
        started.push(input),
        { ...makeRun({ id: 'r', status: 'running' }), subject: makeIssueSubject(Number(input.subject)) }
      ),
    });
    const tell = registry.instancesChanged.heartbeat!;
    const data = tmp('heartbeat');
    await tell({ data, env: {}, instances: [{ name: 'a', repo: 'o/r', every: 5, data: 'data', on }] });
    await expect.poll(() => started.length).toBeGreaterThanOrEqual(2);
    await tell({ data, env: {}, instances: [] });
    const [first, second] = started as { key: string }[];
    expect(started.slice(0, 2)).toEqual([
      { instance: 'a', workflow: 'fast', subject: '3', key: expect.stringMatching(/^a\/fast\/\d+$/) },
      { instance: 'a', workflow: 'fast', subject: '3', key: expect.stringMatching(/^a\/fast\/\d+$/) },
    ]);
    expect(first!.key).not.toBe(second!.key);
  });

  it('starts a due time again after the engine failed it, also after the next interval began', async () => {
    const registry = await readPlugins(
      [],
      { './heartbeat.ts': {} },
      { dir: join(import.meta.dirname, '../examples/plugins') }
    );
    const keys: string[] = [];
    defineFakeEngine({
      startRun: (input: { key: string }) => {
        keys.push(input.key);
        if (keys.length === 1) throw new Error('#3 is busy');
        return { ...makeRun({ id: 'r', status: 'running' }), subject: makeIssueSubject(3) };
      },
    });
    const tell = registry.instancesChanged.heartbeat!;
    const data = tmp('heartbeat-retry');
    const instances = [
      { name: 'b', repo: 'o/r', every: 5, data: 'data', on: { hourly: { heartbeat: { minutes: 60, issue: 3 } } } },
    ];
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await tell({ data, env: {}, instances });
      vi.setSystemTime(Date.now() + 61 * 60_000);
      await tell({ data, env: {}, instances });
      vi.setSystemTime(Date.now() + 60 * 60_000);
      await tell({ data, env: {}, instances });
    } finally {
      await tell({ data, env: {}, instances: [] });
      vi.useRealTimers();
    }
    expect([keys.length, keys[1]]).toEqual([2, keys[0]]);
  });
});
