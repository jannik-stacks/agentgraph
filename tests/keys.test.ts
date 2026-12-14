import { Rpc } from 'effect/rpc';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Effect, Result, Schema } from 'effect';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { loadGraph, type Graph } from '../src/folder.ts';
import settings from '../examples/plugins/trackers/agentgraph.config.ts';
import { type GraphKeys, readKey } from '../src/keys.ts';
import { limits } from '../src/plugins/index.ts';
import { runSessionHooks } from '../src/run/events.ts';
import { claimKey, harnesses } from './fixtures.ts';
import { definePlugin, readPlugins } from '../src/plugin.ts';
import { tmp } from './kit.ts';
import { fresh, graph, services, world } from './world.ts';

const load = async (files: Record<string, string>, extra: readonly unknown[] = []) => {
  const dir = tmp('keys');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const result = await Effect.runPromise(
    Effect.result(loadGraph(dir, harnesses, undefined, [...settings.plugins, ...extra]))
  );
  return Result.isSuccess(result) ? result.success : result.failure.message.split('\n');
};

const agent = { 'agents/a.md': '---\nharness: opencode\n---\n' };
const Usd = Schema.Struct({ usd: Schema.Finite });
const Tier = Schema.Struct({ tier: Schema.Literals(['small', 'large']) });

describe('plugin keys', () => {
  it('reads the plugins wrapper in settings, a workflow and a step, nearest first', async () => {
    const found = await load({
      ...agent,
      'settings.yaml': 'limits-max: { usd-per-run: 20 }\nplugins:\n  limits: { usd-per-run: 6 }\n',
      'workflows/w.md':
        '---\non: issues\nplugins: { limits: { usd-per-run: 4 } }\nsteps:\n  x: { agent: a, plugins: { limits: { usd-per-run: 2 } } }\n  y: { agent: a }\n---\n',
    });
    if (Array.isArray(found)) throw new Error(found.join('\n'));
    expect(
      [{ workflow: 'w', step: 'x' }, { workflow: 'w', step: 'y' }, {}].map(at => readKey(found.keys, 'limits', at))
    ).toEqual([{ 'usd-per-run': 2 }, { 'usd-per-run': 4 }, { 'usd-per-run': 6 }]);
    expect(readKey(found.keys, 'limits-max', { workflow: 'w', step: 'x' })).toEqual({ 'usd-per-run': 20 });
  });

  it('reads the nearest key without a host cap', () => {
    const keys: GraphKeys = [
      { at: 'settings', name: '', path: 'settings.yaml', blocks: { plugins: { limits: { usd: 5, minutes: 9 } } } },
      { at: 'workflow', name: 'w', path: 'workflows/w.md', blocks: { plugins: { limits: { usd: 4 } } } },
      { at: 'step', name: 'w', step: 'build', path: 'workflows/w.md', blocks: { plugins: { limits: { usd: 30 } } } },
    ];
    expect([
      readKey(keys, 'limits', { workflow: 'w', step: 'build' }),
      readKey(keys, 'limits', { workflow: 'w', step: 'test' }),
      readKey(keys, 'limits', { workflow: 'other', step: 'build' }),
      readKey(keys, 'bench', { workflow: 'w', step: 'build' }),
    ]).toEqual([{ usd: 30 }, { usd: 4 }, { usd: 5, minutes: 9 }, undefined]);
  });

  it('refuses a key no listed plugin claims, a bad value and a bare plugin key', async () => {
    const found = await load({
      ...agent,
      'workflows/w.md':
        '---\non: issues\nlimits: { usd-per-run: 1 }\nlimits-max: { usd-per-run: 1 }\nsteps:\n  x: { agent: a, bogus: 1, plugins: { bench: { set: s }, limits: { usd-per-run: 0, memory: 8g } } }\n---\n',
    });
    expect(found).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^workflows\/w\.md: limits: is unexpected, no listed plugin claims it/),
        expect.stringMatching(/^workflows\/w\.md: limits-max: is unexpected, no listed plugin claims it/),
        expect.stringMatching(
          /^workflows\/w\.md: steps\.x\.bogus: is unexpected, no listed plugin claims it, expected: "agent"/
        ),
        'workflows/w.md: steps.x.plugins.bench: is unexpected, no listed plugin claims it',
        'workflows/w.md: steps.x.plugins.limits.usd-per-run: Expected a value greater than 0',
        'workflows/w.md: steps.x.plugins.limits.memory: Expected no excess property',
      ])
    );
  });

  it.each([
    ['a top-level agent key', '---\non: issues\nagent: a\nsteps:\n  x: { agent: a }\n---\n', 'agent'],
    ['an unknown step key', '---\non: issues\nsteps:\n  x: { agent: a, reads: [y] }\n---\n', 'steps.x.reads'],
  ])('names the file and the key for %s', async (_, text, key) => {
    const found = await load({ ...agent, 'workflows/w.md': text });
    expect(found).toEqual(expect.arrayContaining([expect.stringMatching(new RegExp(`^workflows/w\\.md: ${key}: `))]));
  });

  it('lets a plugin claim a key on an agent and a check', async () => {
    const sizer = definePlugin({
      name: 'sizer',
      keys: { size: { at: ['agent', 'check'], schema: Tier } },
    });
    const files = {
      'agents/a.md': '---\nharness: opencode\nsize: { tier: large }\n---\n',
      'checks/c.md': '---\nagent: a\nsize: { tier: huge }\n---\n',
    };
    expect(await load(files, [sizer])).toContain('checks/c.md: size.tier: Expected "small" | "large"');
    expect(await load(files)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^agents\/a\.md: size: is unexpected, no listed plugin claims it/),
        expect.stringMatching(/^checks\/c\.md: size: is unexpected, no listed plugin claims it/),
      ])
    );
  });

  it('keeps agent and check keys out of a request settings context', async () => {
    const Probe = Rpc.make('sizer.probe', { success: Schema.Undefined });
    const sizer = definePlugin({
      name: 'sizer',
      keys: { size: { at: ['agent', 'check'], schema: Tier } },
      handles: [Probe],
      hooks: {
        'sizer.probe': async (_, { keys }) => {
          expectTypeOf(keys.size).toEqualTypeOf<undefined>();
          return keys.size;
        },
      },
    });
    const { openRequests } = await readPlugins([sizer]);
    await expect(openRequests('engine', { data: '/unused', env: {} }).call(Probe, undefined)).resolves.toBeUndefined();
  });

  it.each([
    [
      [definePlugin({ name: 'p', keys: { harness: { at: ['agent'], schema: Usd } } })],
      'plugin p claims the key harness in agent, which the engine already has',
    ],
    [
      [
        definePlugin({ name: 'p', keys: { size: { at: ['check'], schema: Usd } } }),
        definePlugin({ name: 'q', keys: { size: { at: ['check'], schema: Tier } } }),
      ],
      'plugins p and q both claim the key size in check',
    ],
  ])('refuses a clash %#', async (extra, message) => {
    expect(await load(agent, extra)).toContainEqual(expect.stringContaining(message));
  });

  it('keeps the limits key closed and positive', async () => {
    const { schema } = (await readPlugins([limits()])).keys.settings!.limits!;
    const decode = (value: unknown) =>
      Result.isSuccess(Schema.decodeUnknownResult(schema, { onExcessProperty: 'error' })(value));
    expect([
      decode({ 'usd-per-run': 3, minutes: 5 }),
      decode({ 'usd-per-run': 0 }),
      decode({ minutes: -1 }),
      decode({ memory: '8g' }),
    ]).toEqual([true, false, false, false]);
  });
});

describe('plugin data in its own folder', () => {
  const Usd = Schema.Struct({ usd: Schema.Finite });
  const probe = definePlugin({
    name: 'probe',
    keys: { probe: { at: ['settings', 'workflow', 'step'], schema: Usd } },
    hooks: {
      'session.checked': async (_, { keys: { probe: key }, claim, files, subject }) => {
        const seen = {
          key,
          claim: await claim!('workflow', 'issue', 'probe'),
          foreign: await claim!('settings', '', 'limits'),
        };
        await files.write(`${subject!.plugin}-${subject!.id}.json`, JSON.stringify(seen));
        return undefined;
      },
    },
  });
  const readProbed = async (): Promise<Graph> => {
    const probed = await readPlugins([probe]);
    return {
      ...graph,
      keys: [
        ...graph.keys,
        { at: 'workflow', name: 'issue', path: 'workflows/issue.md', blocks: { plugins: { probe: { usd: 9 } } } },
        {
          at: 'step',
          name: 'issue',
          step: 'triage',
          path: 'workflows/issue.md',
          blocks: { plugins: { probe: { usd: 2 } } },
        },
      ],
      registry: {
        ...graph.registry,
        hooks: probed.hooks,
        contexts: { ...graph.registry.contexts, ...probed.contexts },
        keys: {
          ...graph.registry.keys,
          ...Object.fromEntries(
            ['settings', 'workflow', 'step'].map(at => [
              at,
              { ...graph.registry.keys[at as 'step'], ...claimKey('probe', Usd)[at as 'step'] },
            ])
          ),
        },
      },
    };
  };

  it('hands the hook its key for the run step and its files folder for data that follows the subject', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(
      runSessionHooks(await readProbed(), { ...fresh(), workflow: 'issue', step: 'triage' }, { labels: [], events: [] })
    );
    const seen = JSON.parse(readFileSync(join(where.data, 'plugins/probe/folder-7.json'), 'utf8'));
    expect(seen).toEqual({
      key: { usd: 2 },
      claim: { usd: 9 },
      foreign: undefined,
    });
  });
});
