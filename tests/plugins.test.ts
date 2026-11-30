import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { access, mkdtemp, mkdir, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { ConfigProvider, Effect, Layer, Redacted, Schema } from 'effect';
import { asSchema } from 'ai';
import config from '../agentgraph.config.ts';
import { loadGraph } from '../src/folder.ts';
import { makeInstanceHost } from '../src/engine.ts';
import { makePlugin, readPluginEnv, readPlugins, type RunnerHost, tool } from '../src/plugin.ts';
import { Runner } from '../src/sandbox.ts';
import { whyRunnerRefuses } from '../src/services.ts';
import { makeTestGraph } from './fixtures.ts';

const pluginModule = pathToFileURL(join(import.meta.dirname, '../src/plugin.ts')).href;

const search = (name = 'search', toolName = 'issues') => {
  const settings = Schema.Struct({ limit: Schema.FiniteFromString });
  return makePlugin<typeof settings.Type>({
    name,
    settingsSchema: settings,
    tools: {
      [toolName]: tool({
        description: 'Search issues',
        inputSchema: Schema.Struct({ query: Schema.String }),
        execute: ({ query }, ctx) => ctx.tracker.searchIssues(query, { limit: ctx.settings.limit }),
      }),
    },
  });
};

const makeDir = async (files: Record<string, string>) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgraph-plugins-'));
  await Promise.all(
    Object.entries(files).map(async ([path, text]) => {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), text);
    })
  );
  return dir;
};

const readCheckedPlugins = async (plugins: readonly unknown[], settings: Record<string, unknown> = {}) => {
  const dir = await makeDir({ 'settings.yaml': `plugins: ${JSON.stringify(settings)}\n` });
  return (await Effect.runPromise(loadGraph(dir, [], undefined, plugins))).registry;
};

const hook = (name: string) => makePlugin({ name, on: { event: () => undefined, status: () => undefined } });

it('orders hooks by the plugins list', async () => {
  const loaded = await readPlugins([hook('d'), hook('a'), hook('c'), hook('b')]);
  expect(loaded.hooks.map(h => h.plugin)).toEqual(['d', 'a', 'c', 'b']);
});

it('loads settings under a hyphenated plugin name', async () => {
  const loaded = await readCheckedPlugins([search('pr-img')], { 'pr-img': { limit: '10' } });
  expect(loaded.tools.issues!.context({ data: '/unused', env: {} }).settings).toEqual({ limit: 10 });
});

const externalSource = `
import { Schema } from 'effect';
import { tool as sdkTool } from 'ai';
import { makePlugin, tool } from '@jannik-stacks/agi/plugins';
export { sdkTool };
export const Input = Schema.Struct({ query: Schema.String });
export const getScalar = async () => (await import('effect/Schema')).String;
export default makePlugin({ name: 'external', settingsSchema: Input, tools: {
  issues: tool({ description: 'Search', inputSchema: Input, execute: input => input }),
} });
`;

it('loads the tracker example, which wraps a built-in by its package path, under its own name', async () => {
  const example = pathToFileURL(join(import.meta.dirname, '../examples/plugins/trackers/my-folder.ts')).href;
  const picked = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
import { readPlugins } from ${JSON.stringify(pluginModule)};
const { myFolder } = await import(${JSON.stringify(example)});
const { trackers, watches } = await readPlugins([myFolder()]);
const { github } = await import('@jannik-stacks/agi/trackers');
console.log(trackers['my-folder']({ repo: '', studio: '', data: '/unused', env: {}, dir: '/t' }).origin.origin, github().name, Object.keys(watches));
`,
    ],
    { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } }
  );
  expect(picked.trim()).toBe("/t/origin.git github [ 'my-folder' ]");
});

const readExternalPlugin = (dir: string) =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
import { Schema } from 'effect';
import { asSchema, tool as aiTool } from 'ai';
import { readPlugins } from ${JSON.stringify(pluginModule)};
const plugin = await import(${JSON.stringify(pathToFileURL(join(dir, 'external.ts')).href)});
const registry = await readPlugins([plugin.default], { external: { query: 'cache' } });
console.log(JSON.stringify({
  isSharedEffect: plugin.Input.fields.query === Schema.String,
  isSharedAi: plugin.sdkTool === aiTool,
  isSharedLazy: await plugin.getScalar() === Schema.String,
  decoded: Schema.decodeUnknownSync(plugin.Input)({ query: 'retry' }),
  settings: registry.tools.issues.context({ data: '/unused', env: {} }).settings,
  validation: await asSchema(registry.tools.issues.tool.inputSchema).validate({ query: 'retry' }),
  local: plugin.local,
  cjs: plugin.cjsScalar && { isSharedEffect: plugin.cjsScalar === Schema.String, isSharedAi: plugin.cjsTool === aiTool },
}));
`,
      ],
      { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' }
    )
  );

describe('listed plugins', () => {
  it('loads a page-only plugin with decoded settings without reading its data', async () => {
    const dir = await makeDir({ 'pages/count.tsx': 'throw new Error("Node must never import a page");' });
    const count = makePlugin({
      name: 'count',
      settingsSchema: Schema.Struct({ limit: Schema.NumberFromString }),
      studio: {
        title: 'Count',
        page: pathToFileURL(join(dir, 'pages/count.tsx')),
        dataSchema: Schema.NumberFromString,
        read: settings => {
          expectTypeOf(settings.limit).toEqualTypeOf<number>();
          return Effect.succeed(settings.limit);
        },
        watch: settings => [String(settings.limit)],
      },
    });
    expect(await Effect.runPromise(count.studio!.read({ limit: 2 }, { live: makeInstanceHost({ data: dir }) }))).toBe(
      2
    );
    const registry = await readCheckedPlugins([count], { count: { limit: '7' } });
    const page = registry.pages[0]!;
    const data = await Effect.runPromise(page.read({}));
    expect(registry.tools).toEqual({});
    expect({ ...page, watch: page.watch({}) }).toMatchObject({ name: 'count', title: 'Count', watch: ['7'] });
    expect(page.page.pathname).toBe(await realpath(join(dir, 'pages/count.tsx')));
    expect(await Effect.runPromise(Schema.encodeEffect(page.dataSchema)(data))).toBe('7');
  });

  it('refuses a plugin listed twice and a page with an unknown key', async () => {
    const dir = await makeDir({ 'Page.tsx': 'export default () => null;' });
    const page = makePlugin({
      name: 'results',
      studio: {
        title: 'Results',
        page: pathToFileURL(join(dir, 'Page.tsx')),
        dataSchema: Schema.String,
        read: settings => {
          expectTypeOf(settings).toEqualTypeOf<undefined>();
          return Effect.succeed('ok');
        },
      },
    });
    const loaded = await readPlugins([page]);
    expect(await Effect.runPromise(loaded.pages[0]!.read({}))).toBe('ok');
    await expect(readPlugins([page, page])).rejects.toThrow('plugin results is listed twice');
    await expect(readPlugins([{ ...page, studio: { ...page.studio, extra: true } }])).rejects.toThrow('extra');
  });

  it.each([
    [
      'remote',
      {
        studio: {
          title: 'Page',
          page: new URL('https://example.com/Page.tsx'),
          dataSchema: Schema.String,
          read: () => Effect.succeed('ok'),
        },
      },
      'filter',
    ],
    [
      'missing reader',
      { studio: { title: 'Page', page: pathToFileURL('/Page.tsx'), dataSchema: Schema.String } },
      'read',
    ],
  ])('rejects an invalid page: %s', async (_name, parts, error) => {
    await expect(readPlugins([{ name: 'page', ...parts }])).rejects.toThrow(error);
  });

  it('loads engine packages for a plugin outside the clone without node_modules and shares Effect schemas', async () => {
    const dir = await makeDir({ 'external.ts': externalSource });
    await expect(access(join(dir, 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(readExternalPlugin(dir)).toEqual({
      isSharedEffect: true,
      isSharedAi: true,
      isSharedLazy: true,
      decoded: { query: 'retry' },
      settings: { query: 'cache' },
      validation: { success: true, value: { query: 'retry' } },
    });
  });

  it('keeps plugin packages local while sharing engine packages, subpaths and CommonJS imports', async () => {
    const dir = await makeDir({
      'external.ts':
        externalSource.replace("import { Schema } from 'effect';", "import * as Schema from 'effect/Schema';") +
        "export { marker as local, cjsScalar, cjsTool } from 'graph-only';",
      'node_modules/graph-only/package.json': '{"main":"index.cjs"}',
      'node_modules/graph-only/index.cjs': `
exports.marker = 'graph package';
exports.cjsScalar = require('effect/Schema').String;
exports.cjsTool = require('ai').tool;
`,
      'node_modules/effect/package.json': '{"type":"module","exports":{".":"./index.js","./Schema":"./index.js"}}',
      'node_modules/effect/index.js': 'throw new Error("graph Effect must not load");',
      'node_modules/ai/package.json': '{"type":"module","exports":"./index.js"}',
      'node_modules/ai/index.js': 'throw new Error("graph AI SDK must not load");',
      'node_modules/@jannik-stacks/agi/package.json': '{"type":"module","exports":{"./plugins":"./index.js"}}',
      'node_modules/@jannik-stacks/agi/index.js': 'throw new Error("graph engine SDK must not load");',
    });
    expect(readExternalPlugin(dir)).toMatchObject({
      isSharedEffect: true,
      isSharedAi: true,
      isSharedLazy: true,
      decoded: { query: 'retry' },
      settings: { query: 'cache' },
      local: 'graph package',
      cjs: { isSharedEffect: true, isSharedAi: true },
    });
  });

  it('types an SDK tool input and context and refuses input with an unknown key', async () => {
    const settings = Schema.Struct({ limit: Schema.NumberFromString });
    const plugin = makePlugin<typeof settings.Type>({
      name: 'search',
      settingsSchema: settings,
      tools: {
        issues: tool({
          description: 'Search issues',
          inputSchema: Schema.Struct({ query: Schema.String }),
          execute: async ({ query }, ctx) => {
            expectTypeOf(query).toEqualTypeOf<string>();
            expectTypeOf(ctx.settings.limit).toEqualTypeOf<number>();
            expectTypeOf(ctx.tracker.searchIssues).parameter(0).toEqualTypeOf<string>();
            expectTypeOf(ctx.abortSignal).toEqualTypeOf<AbortSignal | undefined>();
            return query;
          },
        }),
      },
    });
    const schema = asSchema(plugin.tools.issues!.inputSchema);
    expect(await schema.validate!({ query: 'cache' })).toEqual({ success: true, value: { query: 'cache' } });
    expect((await schema.validate!({ query: 'cache', extra: true })).success).toBe(false);
  });

  it.each([
    ['unknown namespace', { search: { limit: '10' }, ghost: {} }, 'unknown plugin'],
    ['unknown setting', { search: { limit: '10', extra: true } }, 'extra'],
    ['invalid setting', { search: { limit: 'no' } }, 'plugins.search.limit'],
  ])('rejects %s', async (_name, settings, error) => {
    await expect(readCheckedPlugins([search()], settings)).rejects.toThrow(error);
  });

  it.each([
    ['plugin name', search('search', 'other'), {}, 'plugin search is listed twice'],
    ['tool name', search('other'), { other: { limit: '10' } }, 'tool issues already defined'],
  ])('rejects a colliding %s', async (_name, second, more, error) => {
    await expect(readCheckedPlugins([search(), second], { search: { limit: '10' }, ...more })).rejects.toThrow(error);
  });

  it('checks plugin settings in the graph and keeps tool schemas out of the graph data', async () => {
    const registry = await readCheckedPlugins([search()], { search: { limit: '10' } });
    expect(registry.tools.issues!.context({ data: '/unused', env: {} }).settings).toEqual({ limit: 10 });
    const dir = await makeDir({ 'settings.yaml': 'plugins: { search: { limit: "10" } }\n' });
    const graph = await Effect.runPromise(loadGraph(dir, [], undefined, [search()]));
    expect(JSON.stringify({ ...graph, registry: undefined })).not.toContain('inputSchema');
  });

  it('accepts selected plugin tools without requiring a harness classification', async () => {
    const dir = await makeDir({
      'settings.yaml': 'plugins: { search: { limit: "10" } }\n',
      'agents/reader.md': '---\nharness: custom\ntools: [read, issues]\n---\n',
      'workflows/search.md': '---\non: issues\nagent: reader\n---\n',
    });
    const graph = await Effect.runPromise(
      loadGraph(
        dir,
        [
          {
            name: 'custom',
            package: 'custom',
            classify: name => (name === 'read' ? 'read' : undefined),
            check: agent => (agent.tools.includes('issues') ? ['plugin tool reached harness check'] : []),
          },
        ],
        undefined,
        [...config.plugins, search()]
      )
    );
    expect(graph.agents.reader!.tools).toEqual(['read', 'issues']);
  });

  it('reserves tools classified by any harness during graph checks', async () => {
    const dir = await makeDir({ 'settings.yaml': 'plugins: { search: { limit: "10" } }\n' });
    await expect(
      Effect.runPromise(
        loadGraph(
          dir,
          [
            { name: 'custom', package: 'custom', classify: () => undefined },
            { name: 'reader', package: 'reader', classify: name => (name === 'read' ? 'read' : undefined) },
          ],
          undefined,
          [search('search', 'read')]
        )
      )
    ).rejects.toThrow('tool read is a harness built-in');
  });

  it('rejects settings on a plugin without a schema', async () => {
    await expect(readPlugins([hook('plain')], { plain: { limit: 1 } })).rejects.toThrow('no settingsSchema');
  });

  it('refuses a plugin name that is not lowercase, and the engine name', async () => {
    await expect(readPlugins([hook('Mine')])).rejects.toThrow();
    await expect(readPlugins([hook('engine')])).rejects.toThrow();
    expect(Object.keys((await readPlugins([hook('my-plugin_2')])).env)).toEqual(['my-plugin_2']);
  });

  it('gives each plugin the env it declares, shared or not', async () => {
    const host = { data: '/unused', env: { AGENTGRAPH_X: 'secret' } };
    const owner = (name: string) => makePlugin({ name, env: ['AGENTGRAPH_X'], on: { status: () => undefined } });
    const loaded = await readPlugins([owner('a'), owner('b'), hook('c')]);
    expect(loaded.hooks.map(h => Redacted.value(h.context(host).env.AGENTGRAPH_X ?? Redacted.make('')))).toEqual([
      'secret',
      'secret',
      '',
    ]);
    expect(loaded.env).toEqual({ a: ['AGENTGRAPH_X'], b: ['AGENTGRAPH_X'], c: [] });
  });

  it('reads a declared env name from its _FILE form', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'agentgraph-env-')), 'secret');
    await writeFile(file, 'from file');
    const read = (env: Record<string, string>) =>
      Effect.runSync(
        Effect.provideService(
          readPluginEnv(['AGENTGRAPH_X']),
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env })
        )
      );
    expect([
      read({ AGENTGRAPH_X_FILE: file }),
      read({ AGENTGRAPH_X: 'direct', AGENTGRAPH_X_FILE: file }),
      read({}),
    ]).toEqual([{ AGENTGRAPH_X: 'from file' }, { AGENTGRAPH_X: 'direct' }, {}]);
  });

  it('hands a watch its decoded settings and its files under the plugin folder', async () => {
    const seen: unknown[] = [];
    const watcher = makePlugin({
      name: 'watcher',
      settingsSchema: Schema.Struct({ limit: Schema.Number }),
      watch: async c => (seen.push(c.settings), await c.files.write('cursor', 'x'), async () => {}),
    });
    const data = await mkdtemp(join(tmpdir(), 'agentgraph-watch-data-'));
    const { watches } = await readPlugins([watcher], { watcher: { limit: 3 } });
    const stop = await watches.watcher!({
      data,
      env: {},
      readInstances: () => [],
      deliver: async () => ({ added: 0, dropped: 0 }),
    });
    await stop();
    expect([seen, readFileSync(join(data, 'plugins', 'watcher', 'cursor'), 'utf8')]).toEqual([[{ limit: 3 }], 'x']);
  });
});

describe('tool input schemas', () => {
  type Json = Record<string, unknown>;
  const matches = (schema: Json, value: unknown, root: Json = schema): boolean => {
    if (typeof schema.$ref === 'string')
      return matches(root.$defs![schema.$ref.slice('#/$defs/'.length) as never], value, root);
    if (Array.isArray(schema.anyOf)) return schema.anyOf.some(s => matches(s as Json, value, root));
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
    const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    if (schema.type === 'integer') return Number.isInteger(value);
    if (schema.type && schema.type !== kind) return false;
    if (kind === 'array' && schema.items)
      return (value as unknown[]).every(v => matches(schema.items as Json, v, root));
    if (kind !== 'object') return true;
    const properties = (schema.properties ?? {}) as Record<string, Json>;
    const entries = Object.entries(value as Json);
    return (
      ((schema.required ?? []) as string[]).every(key => key in (value as Json)) &&
      entries.every(([key, v]) =>
        properties[key] ? matches(properties[key], v, root) : schema.additionalProperties !== false
      )
    );
  };
  interface Node {
    readonly size: number;
    readonly children?: readonly Node[];
  }
  const Node = Schema.Struct({
    size: Schema.Number,
    children: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<Node> => Node))),
  }).annotate({ identifier: 'Node' });
  const input = Schema.Struct({
    state: Schema.optional(Schema.Literals(['open', 'closed'])),
    note: Schema.NullOr(Schema.String),
    clear: Schema.optionalKey(Schema.NullOr(Schema.String)),
    count: Schema.Int,
    mode: Schema.optionalKey(Schema.Union([Schema.Number, Schema.Literals(['NaN', 'Infinity', '-Infinity'])])),
    tree: Node,
  });
  const valid = { note: null, count: 1, tree: { size: 1 } };

  it.each([
    ['the smallest input', valid],
    ['an optional literal', { ...valid, state: 'open' }],
    ['null for an optional field', { ...valid, state: null }],
    ['an unknown literal', { ...valid, state: 'all' }],
    ['a nullable field set', { ...valid, note: 'hi' }],
    ['a missing nullable field', { count: 1, tree: { size: 1 } }],
    ['null for an optional nullable field', { ...valid, clear: null }],
    ['a string for an optional nullable field', { ...valid, clear: 'x' }],
    ['NaN as a string', { ...valid, count: 'NaN' }],
    ['Infinity as a string', { ...valid, tree: { size: 'Infinity' } }],
    ['a declared Infinity string', { ...valid, mode: 'Infinity' }],
    ['a number beside declared strings', { ...valid, mode: 1.5 }],
    ['an undeclared string beside declared strings', { ...valid, mode: 'Inf' }],
    ['a fraction for an integer', { ...valid, count: 1.5 }],
    ['nested definitions', { ...valid, tree: { size: 1, children: [{ size: 2, children: [] }] } }],
    ['a bad nested node', { ...valid, tree: { size: 1, children: [{ size: 'big' }] } }],
    ['an extra key', { ...valid, extra: true }],
  ])('advertises what the validator accepts: %s', async (_name, value) => {
    const schema = asSchema(tool({ description: 'Probe', inputSchema: input, execute: x => x }).inputSchema);
    const advertised = (await schema.jsonSchema) as Json;
    expect(advertised.$defs).toHaveProperty('Node');
    expect(matches(advertised, value)).toBe((await schema.validate!(value)).success);
  });
});

describe('runner plugins', () => {
  const graph = { ...makeTestGraph('graph'), image: 'custom:1' };
  const writeConfig = async (runner: string) => {
    const dir = await makeDir({
      'agentgraph.config.ts': `import config from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../agentgraph.config.ts')).href)};
import { Effect, Layer } from '${import.meta.resolve('effect')}';
import { Runner } from '${pathToFileURL(join(import.meta.dirname, '../src/sandbox.ts')).href}';
export default { ...config, plugins: [...config.plugins, { name: 'mine', runner: () => ${runner} }] };
`,
    });
    return join(dir, 'agentgraph.config.ts');
  };
  const why = async (runner: string, config = '') =>
    Effect.runPromise(
      whyRunnerRefuses({ runner, data: '/unused', image: 'unused', pluginEnv: {}, config }, graph).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} }))
      )
    );

  it('refuses a graph by the selected runner at check time', async () => {
    const config = await writeConfig(
      "Layer.succeed(Runner, { open: () => Effect.die('unused'), whyRefused: graph => graph.image && 'mine runs no custom image' })"
    );
    expect(await why('local')).toBeUndefined();
    expect(await why('mine', config)).toBe('mine runs no custom image');
    expect(await why('github')).toBe('no runner plugin github; runners: local, box');
    expect(await why('box')).toContain('the box runner needs');
  });

  it('refuses a runner whose layer provides no Runner', async () => {
    expect(await why('mine', await writeConfig('Layer.empty'))).toBe('runner mine provides no Runner');
  });

  it('types the runner host and the layer a runner returns', () => {
    type Member = NonNullable<Parameters<typeof makePlugin>[0]['runner']>;
    const runner = Layer.succeed(Runner, { open: () => Effect.die('unused') });
    expectTypeOf<(host: Pick<RunnerHost, 'data'>) => typeof runner>().toExtend<Member>();
    expectTypeOf<(host: { url: string }) => typeof runner>().not.toExtend<Member>();
    expectTypeOf<(host: RunnerHost) => string>().not.toExtend<Member>();
  });
});
