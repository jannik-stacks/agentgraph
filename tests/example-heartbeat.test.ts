import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readPlugins } from '../src/plugin.ts';
import type { Event } from '../src/event.ts';

describe('the heartbeat example', () => {
  it('delivers a trigger event for the workflow and issue on each beat', async () => {
    const registry = await readPlugins(
      [],
      { './heartbeat.ts': {} },
      { dir: join(import.meta.dirname, '../examples/plugins') }
    );
    expect(Object.keys(registry.triggers)).toContain('heartbeat');

    const delivered: { instance: string; events: Event[] }[] = [];
    const stop = await registry.watches.heartbeat!({
      data: '',
      env: {},
      readInstances: async () =>
        [
          {
            name: 'a',
            on: {
              nightly: { heartbeat: { minutes: 0.001, issue: 3 } },
              hourly: { heartbeat: { minutes: 60, issue: 4 } },
              quiet: {},
            },
          },
        ] as never,
      deliver: async (delivery: { instance: string; events: Event[] }) => (
        delivered.push(delivery),
        { added: 1, dropped: 0 }
      ),
    } as never);
    await expect.poll(() => delivered.length, { timeout: 3000 }).toBe(1);
    await stop();

    expect(delivered[0]).toMatchObject({
      instance: 'a',
      events: [{ kind: 'trigger', issue: 3, trigger: { workflow: 'nightly', key: 'heartbeat' } }],
    });
    expect(delivered.flatMap(d => d.events.map(event => event.issue))).toEqual([3]);
  });
});
