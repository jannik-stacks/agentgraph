import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ConfigProvider, Effect, Schema } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { loadShippedGraph } from './fixtures.ts';
import { definePlugin } from '../src/plugin.ts';
import { begin } from '../src/workflow.ts';
import { makeIssueSubject } from './kit.ts';
import { driveStored, services, world } from './world.ts';

const search = (name = 'search') =>
  definePlugin({
    name,
    tools: Object.fromEntries(
      ['issues', 'other'].map(tool => [
        tool,
        { description: 'Search issues', input: Schema.Struct({}), run: async () => name },
      ])
    ),
  });

const makeGraphDir = async (files: Record<string, string>) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgraph-tool-check-'));
  await Promise.all(
    Object.entries(files).map(async ([path, text]) => {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), text);
    })
  );
  return dir;
};

const files = (tools: string[]) => ({
  'agents/a.md': `---\nharness: custom\ntools: ${JSON.stringify(tools)}\n---\n`,
  'workflows/w.md': '---\non: issues\n---\n',
});

const reads = (name: string) => (name === 'read' ? ('read' as const) : undefined);

const readGraph = (dir: string, harnesses: Parameters<typeof loadShippedGraph>[1], plugins = [search()]) =>
  Effect.runPromise(
    loadShippedGraph(dir, harnesses, undefined, plugins).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} }))
    )
  );

describe('agent tools', () => {
  it('still resolves custom tools separately for each agent and checks only harness tools', async () => {
    const check = vi.fn<NonNullable<Parameters<typeof loadShippedGraph>[1][number]['check']>>(() => []);
    const dir = await makeGraphDir({
      ...files(['read', 'search.issues']),
      'agents/b.md': '---\nharness: custom\ntools: [grep, search.other]\n---\n',
      'workflows/w.md': '---\non: issues\nsteps:\n  x: { agent: a }\n  y: { agent: b }\n---\n',
    });
    const graph = await readGraph(dir, [
      {
        name: 'custom',
        package: 'custom',
        classify: name => (['read', 'grep'].includes(name) ? 'read' : undefined),
        check,
      },
    ]);
    expect(graph.agents.a!.tools).toEqual(['read', 'search.issues']);
    expect(graph.agents.b!.tools).toEqual(['grep', 'search.other']);
    expect(check.mock.calls.map(([agent]) => agent.tools)).toEqual([['read'], ['grep']]);
  });

  it('marks an agent whose harness tools only read as readonly', async () => {
    const dir = await makeGraphDir({
      ...files(['read', 'search.issues']),
      'agents/b.md': '---\nharness: custom\ntools: [read, edit]\n---\n',
      'workflows/w.md': '---\non: issues\nsteps:\n  x: { agent: a }\n  y: { agent: b }\n---\n',
    });
    const graph = await readGraph(dir, [
      {
        name: 'custom',
        package: 'custom',
        classify: name => (name === 'edit' ? 'write' : name === 'read' ? 'read' : undefined),
      },
    ]);
    expect(graph.agents.a!.readonly).toBe(true);
    expect(graph.agents.b!.readonly).toBeUndefined();
  });

  it.each([
    ['tools that write', 'tools: [read, edit]', 'b runs beside other steps, so give it only tools that read'],
    ['session: same', 'tools: [read]\nsession: same', 'b runs beside other steps, so drop session: same'],
  ])('rejects a step that runs beside others when its agent has %s', async (_case, front, reason) => {
    const dir = await makeGraphDir({
      ...files(['read', 'search.issues']),
      'agents/b.md': `---\nharness: custom\n${front}\n---\n`,
      'workflows/w.md':
        '---\non: issues\nsteps:\n  x: { agent: a }\n  y: { agent: a, needs: [x] }\n  z: { agent: b, needs: [x] }\n---\n',
    });
    const classify = (name: string) => (name === 'edit' ? 'write' : name === 'read' ? 'read' : undefined);
    await expect(readGraph(dir, [{ name: 'custom', package: 'custom', classify }])).rejects.toThrow(
      `workflows/w.md: steps.z.agent: ${reason}`
    );
  });

  it('does not take a repeated need for the same steps as a different pair', async () => {
    const dir = await makeGraphDir({
      ...files(['read']),
      'workflows/w.md':
        '---\non: issues\nsteps:\n  x: { agent: a }\n  y: { agent: a, needs: [x] }\n  z: { agent: a, needs: [x, y] }\n  w: { agent: a, needs: [x, x] }\n---\n',
    });
    await expect(readGraph(dir, [{ name: 'custom', package: 'custom', classify: reads }])).rejects.toThrow(
      'workflows/w.md: steps.w.needs: name z, or the same steps as it to run beside it'
    );
  });

  it.each(['missing', 'constructor', 'issues(pattern)', 'folder.nope'])(
    'reports unknown tool %s plainly',
    async name => {
      const dir = await makeGraphDir(files(['read', name]));
      await expect(
        readGraph(dir, [
          { name: 'custom', package: 'custom', classify: name => (name === 'read' ? 'read' : undefined) },
        ])
      ).rejects.toThrow(`agents/a.md: tools: unknown tool ${name}`);
    }
  );

  it('resolves a short tool name to the one plugin tool of that name', async () => {
    const dir = await makeGraphDir({
      ...files(['read', 'issues']),
      'workflows/w.md': '---\non: issues\nsteps:\n  x: { agent: a }\n  y: { run: "true", tools: [other] }\n---\n',
    });
    const graph = await readGraph(dir, [{ name: 'custom', package: 'custom', classify: reads }]);
    expect(graph.agents.a!.tools).toEqual(['read', 'search.issues']);
    expect(graph.workflows.w!.steps[1]!.does).toMatchObject({ tools: ['search.other'] });
  });

  it('reports a short tool name that several plugins define', async () => {
    const dir = await makeGraphDir(files(['issues']));
    await expect(
      readGraph(dir, [{ name: 'custom', package: 'custom', classify: reads }], [search(), search('find')])
    ).rejects.toThrow('agents/a.md: tools: issues names search.issues and find.issues');
  });

  it('reports a short tool name that is both a harness tool and a plugin tool', async () => {
    const dir = await makeGraphDir(files(['issues']));
    await expect(readGraph(dir, [{ name: 'custom', package: 'custom', classify: () => 'read' }])).rejects.toThrow(
      'agents/a.md: tools: issues names issues and search.issues'
    );
  });

  it('calls the provider named by a workflow step and rejects the same workflow when that provider is missing', async () => {
    const where = world();
    const agi = join(import.meta.dirname, '../infra/local/sandbox/agi.mjs');
    const dns = join(import.meta.dirname, 'doubles/internal-dns.mjs');
    const dir = await makeGraphDir({
      'workflows/w.md': `---
on: issues
steps:
  lookup:
    run: NODE_OPTIONS= command node --import "${dns}" "${agi}" tool find.issues | grep -Fx find
    tools: [find.issues]
---
`,
    });
    const fallback = search();
    const graph = await readGraph(dir, [], [fallback, search('find')]);
    const flow = graph.workflows.w!;
    const run = begin(flow, { id: 'lookup', subject: makeIssueSubject(7), started: new Date().toISOString() });
    const done = await services(where, []).run(driveStored(flow, run, graph));
    expect(done.status).toBe('done');
    await expect(readGraph(dir, [], [fallback])).rejects.toThrow(
      'workflows/w.md: steps.lookup.tools: unknown tool find.issues'
    );
  });

  it('reports an unknown tool on a run step', async () => {
    const dir = await makeGraphDir({
      ...files(['read']),
      'workflows/w.md': '---\non: issues\nsteps:\n  x: { run: "true", tools: [search.issues, search.nope] }\n---\n',
    });
    await expect(readGraph(dir, [{ name: 'custom', package: 'custom', classify: () => 'read' }])).rejects.toThrow(
      'workflows/w.md: steps.x.tools: unknown tool search.nope'
    );
  });

  it.each([
    ['missing', undefined],
    ['not a function', 'read'],
    ['invalid result', () => 'invalid'],
  ])('rejects a classifier that is %s', async (_name, classify) => {
    const dir = await makeGraphDir(files(['search.issues', 'missing']));
    const harness = { name: 'custom', package: 'custom', classify: () => undefined };
    Object.defineProperty(harness, 'classify', { value: classify });
    await expect(readGraph(dir, [harness])).rejects.toThrow('agents/a.md: tools: unknown tool missing');
  });
});

describe('agent package', () => {
  it.each([
    [undefined, 'custom-cli'],
    ['other', 'other-cli'],
  ])('follows the harness override %s to %s', async (harness, expected) => {
    const dir = await makeGraphDir(files(['search.issues']));
    const graph = await Effect.runPromise(
      loadShippedGraph(
        dir,
        [
          { name: 'custom', package: 'custom-cli', classify: () => undefined },
          { name: 'other', package: 'other-cli', classify: () => undefined },
        ],
        harness,
        [search()]
      ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })))
    );
    expect(graph.agents.a?.package).toBe(expected);
  });
});
