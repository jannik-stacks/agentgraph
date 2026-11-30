import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { readPlugins } from '../src/plugin.ts';
import { runSteps } from '../src/run/steps.ts';
import type { SessionEvent } from '../src/types.ts';
import { fakeDocker, reply, start } from './fixtures.ts';
import { fresh, graph, readTrace, services, w, world } from './world.ts';

const usage = (usd: number): SessionEvent => ({ type: 'usage', input: 1, output: 1, usd });
const tool = (id: string): SessionEvent => ({ type: 'tool', id, name: 'bash', input: {}, ok: true, output: '' });

const load = async (cap: object) => {
  const dir = join(import.meta.dirname, '../examples/plugins');
  const loaded = await readPlugins([], { './spend-cap.ts': cap }, { dir });
  return {
    ...graph,
    keys: [{ at: 'settings' as const, name: '', path: 'settings.yaml', blocks: { plugins: { 'spend-cap': cap } } }],
    registry: {
      ...graph.registry,
      hooks: [...loaded.hooks, ...graph.registry.hooks.filter(h => h.plugin !== 'limits')],
      contexts: { ...graph.registry.contexts, ...loaded.contexts },
    },
  };
};

describe('the spend-cap example', () => {
  beforeAll(() => fakeDocker().restore);
  const long = [
    start('t1'),
    usage(0.3),
    tool('a'),
    usage(0.3),
    tool('b'),
    usage(0.3),
    reply({ kind: 'comment', body: 'Brief' }),
  ];

  it('stops the run in the session where spend passes the cap', async () => {
    const where = world();
    const stopped = await services(where, [long]).run(runSteps(w, fresh(), await load({ usd: 0.5 })));
    expect(stopped).toMatchObject({ status: 'stopped', reason: 'Spent $0.6, over the $0.5 cap.' });
    const events = readTrace(where.data, 'run-7').flatMap(t => ('sessionEvent' in t ? [t.sessionEvent.type] : []));
    expect(events).toEqual(['start', 'usage', 'tool', 'usage']);
  });
});
