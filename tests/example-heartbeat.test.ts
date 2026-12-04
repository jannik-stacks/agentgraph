import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readPlugins } from '../src/plugin.ts';
import { makeIssueSubject, makeRun, defineFakeEngine } from './kit.ts';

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
      readInstances: () => [{ name: 'a', on }],
      startRun: (input: { subject: string }) => (
        started.push(input),
        { ...makeRun({ id: 'r', status: 'running' }), subject: makeIssueSubject(Number(input.subject)) }
      ),
    });
    const stop = await registry.watches.heartbeat!({
      data: '',
      env: {},
      readInstances: async () => [],
    } as never);
    await expect.poll(() => started.length).toBeGreaterThanOrEqual(2);
    await stop();
    expect(started.slice(0, 2)).toEqual([
      { instance: 'a', workflow: 'fast', subject: '3' },
      { instance: 'a', workflow: 'fast', subject: '3' },
    ]);
  });
});
