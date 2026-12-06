import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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
});
