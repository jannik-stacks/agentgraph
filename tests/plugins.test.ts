import { plugins } from '../src/plugins/index.ts';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { access, mkdtemp, mkdir, writeFile, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { ConfigProvider, Effect, Layer, Redacted, Schema } from 'effect';
import { asSchema } from 'ai';
import { loadGraph } from '../src/folder.ts';
import { makeInstanceHost } from '../src/engine.ts';
import { makePlugin, readPluginEnv, readPlugins, type RunnerHost, tool } from '../src/plugin.ts';
import { Runner } from '../src/sandbox.ts';
import { whyRunnerRefuses } from '../src/services.ts';
import { makeTestGraph } from './fixtures.ts';

const source = (name = 'search', toolName = 'issues') => `
import { makePlugin, readPlugins, tool } from '${pathToFileURL(join(import.meta.dirname, '../src/plugin.ts')).href}';
import { Schema } from '${import.meta.resolve('effect')}';
const settings=Schema.Struct({limit:Schema.FiniteFromString});
export default makePlugin<typeof settings.Type>({name:'${name}',settingsSchema:settings,tools:{'${toolName}':tool({description:'Search issues',inputSchema:Schema.Struct({query:Schema.String}),execute:({query},ctx)=>ctx.tracker.searchIssues(query,{limit:ctx.settings.limit})})}});
`;

const makePluginDir = async (files: Record<string, string>) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentgraph-plugins-'));
  await Promise.all(
    Object.entries(files).map(async ([path, text]) => {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), text);
    })
  );
  return dir;
};

const readCheckedPlugins = async (dir: string, settings: Record<string, unknown> = {}) => {
  await writeFile(join(dir, 'settings.yaml'), `plugins: ${JSON.stringify(settings)}\n`);
  return (await Effect.runPromise(loadGraph(dir, []))).registry;
};

const hook = (name: string, settings = '') =>
  `import { Schema } from 'effect'; import { makePlugin } from '@jannik-stacks/agi/plugins';
export default makePlugin({ name: '${name}', ${settings} on: { event: () => undefined, status: () => undefined } });`;

it('orders hooks by the plugins keys in settings, then by filename', async () => {
  const withSettings = 'settingsSchema: Schema.Struct({}),';
  const dir = await makePluginDir({
    'plugins/a.ts': hook('a', withSettings),
    'plugins/b.ts': hook('b'),
    'plugins/c.ts': hook('c', withSettings),
    'plugins/d.ts': hook('d', withSettings),
  });
  const loaded = await readCheckedPlugins(dir, { d: {}, a: {} });
  expect(loaded.hooks.map(h => h.plugin)).toEqual(['d', 'a', 'b', 'c']);
});

it('orders hooks by origin before settings, so a shipped plugin speaks after a graph plugin', async () => {
  const dir = await makePluginDir({ 'plugins/a.ts': hook('a'), 'plugins/b.ts': hook('b') });
  const shipped = makePlugin({ name: 's', on: { status: () => undefined } });
  for (const origin of ['host', 'repo'] as const)
    expect(
      (await readPlugins(dir, { s: {}, b: {} }, { builtins: [shipped], origin })).hooks.map(h => h.plugin)
    ).toEqual(['b', 'a', 's']);
});

it('records where each plugin came from without refusing any', async () => {
  const dir = await makePluginDir({ 'plugins/a.ts': hook('a') });
  const shipped = makePlugin({ name: 'b', on: { status: () => undefined } });
  const read = (origin?: 'host' | 'repo') =>
    readPlugins(dir, {}, { builtins: [shipped], ...(origin && { origin }) }).then(r => r.origins);
  expect(await Promise.all([read('host'), read('repo'), read()])).toEqual([
    { a: 'host', b: 'shipped' },
    { a: 'repo', b: 'shipped' },
    { a: 'repo', b: 'shipped' },
  ]);
});

it('loads settings under a hyphenated plugin name', async () => {
  const dir = await makePluginDir({ 'plugins/pr-img.ts': source('pr-img') });
  const loaded = await readCheckedPlugins(dir, { 'pr-img': { limit: '10' } });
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
  const dir = await makePluginDir({
    'plugins/my-folder.ts': readFileSync(
      join(import.meta.dirname, '../examples/plugins/trackers/my-folder.ts'),
      'utf8'
    ),
  });
  const picked = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
import { readPlugins } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/plugin.ts')).href)};
const { trackers, watches } = await readPlugins(${JSON.stringify(dir)}, {}, { origin: 'host' });
const { github } = await import('@jannik-stacks/agi/trackers');
console.log(trackers['my-folder']({ repo: '', studio: '', data: '/unused', env: {}, dir: '/t' }).origin.origin, github.name, Object.keys(watches));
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
import { readPlugins } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/plugin.ts')).href)};
const registry = await readPlugins(${JSON.stringify(dir)}, { external: { query: 'cache' } });
const plugin = await import(${JSON.stringify(pathToFileURL(join(dir, 'plugins/external.ts')).href)});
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

describe('plugin directory errors', () => {
  it('rejects a plugin directory that is a file', async () => {
    const dir = await makePluginDir({ plugins: 'unreadable directory' });
    await expect(readPlugins(dir)).rejects.toThrow('ENOTDIR');
  });
});

describe('graph plugins', () => {
  it('loads a page-only plugin with decoded settings without reading its data', async () => {
    const dir = await makePluginDir({
      'plugins/count.ts': `
import { makePlugin } from '${pathToFileURL(join(import.meta.dirname, '../src/plugin.ts')).href}';
import { Effect, Schema } from '${import.meta.resolve('effect')}';
export default makePlugin({ name: 'count', settingsSchema: Schema.Struct({ limit: Schema.NumberFromString }),
studio: { title: 'Count', page: new URL('./pages/count.tsx', import.meta.url), dataSchema: Schema.NumberFromString,
read: settings => Effect.succeed(settings.limit), watch: settings => [String(settings.limit)] } });
`,
      'plugins/pages/count.tsx': 'throw new Error("Node must never import a page");',
    });
    const typed = makePlugin({
      name: 'typed',
      settingsSchema: Schema.Struct({ limit: Schema.NumberFromString }),
      studio: {
        title: 'Typed',
        page: pathToFileURL(join(dir, 'plugins/pages/count.tsx')),
        dataSchema: Schema.NumberFromString,
        read: settings => {
          expectTypeOf(settings.limit).toEqualTypeOf<number>();
          return Effect.succeed(settings.limit);
        },
      },
    });
    expect(await Effect.runPromise(typed.studio!.read({ limit: 2 }, { live: makeInstanceHost({ data: dir }) }))).toBe(
      2
    );
    const registry = await readCheckedPlugins(dir, { count: { limit: '7' } });
    const page = registry.pages[0]!;
    const data = await Effect.runPromise(page.read({}));
    expect(registry.tools).toEqual({});
    expect({ ...page, watch: page.watch({}) }).toMatchObject({ name: 'count', title: 'Count', watch: ['7'] });
    expect(page.page.pathname).toBe(await realpath(join(dir, 'plugins/pages/count.tsx')));
    expect(await Effect.runPromise(Schema.encodeEffect(page.dataSchema)(data))).toBe('7');
  });

  it('uses the same validation and collision rules for built-in pages', async () => {
    const dir = await makePluginDir({ 'Page.tsx': 'export default () => null;' });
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
    const loaded = await readPlugins(dir, {}, { builtins: [page] });
    expect(await Effect.runPromise(loaded.pages[0]!.read({}))).toBe('ok');
    expect(loaded.pages.map(page => page.builtin)).toEqual([true]);
    expect(loaded.origins).toEqual({ results: 'shipped' });
    await expect(readPlugins(dir, {}, { builtins: [page, page] })).rejects.toThrow('plugin results already defined');
    await expect(
      readPlugins(dir, {}, { builtins: [{ ...page, studio: { ...page.studio, extra: true } }] })
    ).rejects.toThrow('extra');
  });

  it.each([
    ['empty', {}, 'none of tools, hooks, studio, tracker, runner, auth'],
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
    const dir = await makePluginDir({});
    await expect(readPlugins(dir, {}, { builtins: [{ name: 'page', ...parts }] })).rejects.toThrow(error);
  });

  it('loads engine packages from an external graph without node_modules and shares Effect schemas', async () => {
    const dir = await makePluginDir({ 'plugins/external.ts': externalSource });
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

  it('keeps graph packages local while sharing engine packages, subpaths and CommonJS imports', async () => {
    const dir = await makePluginDir({
      'plugins/external.ts':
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
    const dir = await makePluginDir({ 'plugins/a.ts': source() });
    await expect(readCheckedPlugins(dir, settings)).rejects.toThrow(error);
  });

  it.each([
    ['plugin id', source('search', 'other'), 'plugin search already defined'],
    ['tool name', source('other'), 'tool issues already defined'],
  ])('rejects a colliding %s', async (_name, second, error) => {
    const dir = await makePluginDir({ 'plugins/a.ts': source(), 'plugins/b.ts': second });
    await expect(readCheckedPlugins(dir, { search: { limit: '10' }, other: { limit: '10' } })).rejects.toThrow(error);
  });

  it('checks plugin settings in the graph and hashes local helper source', async () => {
    const dir = await makePluginDir({
      'settings.yaml': 'plugins: { search: { limit: "10" } }\n',
      'plugins/a.ts': source(),
      'plugins/lib/helper.ts': 'export const value = 1;',
    });
    const graph = await Effect.runPromise(loadGraph(dir, []));
    await writeFile(join(dir, 'plugins/lib/helper.ts'), 'export const value = 2;');
    const changed = await Effect.runPromise(loadGraph(dir, []));
    expect(graph.registry.tools.issues!.context({ data: '/unused', env: {} }).settings).toEqual({ limit: 10 });
    expect(JSON.stringify({ ...graph, registry: undefined })).not.toContain('inputSchema');
    expect(changed.sha).not.toBe(graph.sha);
  });

  it('accepts selected plugin tools without requiring a harness classification', async () => {
    const dir = await makePluginDir({
      'settings.yaml': 'plugins: { search: { limit: "10" } }\n',
      'plugins/search.ts': source(),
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
        plugins
      )
    );
    expect(graph.agents.reader!.tools).toEqual(['read', 'issues']);
  });

  it('reserves tools classified by any harness during graph checks', async () => {
    const dir = await makePluginDir({
      'settings.yaml': 'plugins: { search: { limit: "10" } }\n',
      'plugins/a.ts': source('search', 'read'),
    });
    await expect(
      Effect.runPromise(
        loadGraph(dir, [
          { name: 'custom', package: 'custom', classify: () => undefined },
          { name: 'reader', package: 'reader', classify: name => (name === 'read' ? 'read' : undefined) },
        ])
      )
    ).rejects.toThrow('tool read is a harness built-in');
  });

  it('rejects a graph-discovery symlink outside the graph', async () => {
    const outside = await makePluginDir({ 'outside.ts': source() });
    const dir = await makePluginDir({ 'plugins/a.ts': source() });
    await symlink(join(outside, 'outside.ts'), join(dir, 'plugins/b.ts'));
    await expect(readCheckedPlugins(dir, { search: { limit: '10' } })).rejects.toThrow('symlink escapes');
  });

  it('rejects a discovery symlink whose target would escape source hashing', async () => {
    const dir = await makePluginDir({ 'entry.ts': source() });
    await mkdir(join(dir, 'plugins'));
    await symlink(join(dir, 'entry.ts'), join(dir, 'plugins/a.ts'));
    await expect(readCheckedPlugins(dir, { search: { limit: '10' } })).rejects.toThrow('symlink entries');
  });

  it('rejects settings on a plugin without a schema', async () => {
    const dir = await makePluginDir({
      'plugins/a.ts': source()
        .replace('settingsSchema:settings,', '')
        .replace('makePlugin<typeof settings.Type>', 'makePlugin')
        .replace('limit:ctx.settings.limit', 'limit:10'),
    });
    await expect(readCheckedPlugins(dir, { search: { limit: 1 } })).rejects.toThrow('no settingsSchema');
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
  const runnerSource = `import { Effect, Layer } from '${import.meta.resolve('effect')}';
import { Runner } from '${pathToFileURL(join(import.meta.dirname, '../src/sandbox.ts')).href}';
export default { name: 'mine', runner: () => Layer.succeed(Runner, { open: () => Effect.die('unused'), whyRefused: graph => graph.image && 'mine runs no custom image' }) };
`;
  const graph = { ...makeTestGraph('graph'), image: 'custom:1' };
  const why = async (runner: string, dir?: string, fromRepo = false) =>
    Effect.runPromise(
      whyRunnerRefuses(
        { runner, data: '/unused', image: 'unused', pluginEnv: {}, plugins: {} },
        dir ? { dir, fromRepo } : undefined,
        graph
      ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })))
    );

  it('refuses a graph by the selected runner at check time, from the built-ins and the host graph only', async () => {
    const dir = await makePluginDir({ 'plugins/mine.ts': runnerSource });
    await writeFile(join(dir, 'settings.yaml'), 'plugins: {}\n');
    expect(await why('local')).toBeUndefined();
    expect(await why('mine', dir)).toBe('mine runs no custom image');
    expect(await why('mine', dir, true)).toContain('runner mine is a plugin of a graph read from the repo');
    expect(await why('github')).toBe('plugin github has no runner');
    expect(await why('nope')).toBe('no runner plugin nope; runners: local, box');
    expect(await why('box')).toContain('the box runner needs');
  });

  it('refuses a runner whose layer provides no Runner', async () => {
    const dir = await makePluginDir({
      'plugins/mine.ts': `import { Layer } from '${import.meta.resolve('effect')}';\nexport default { name: 'mine', runner: () => Layer.empty };\n`,
    });
    await writeFile(join(dir, 'settings.yaml'), 'plugins: {}\n');
    expect(await why('mine', dir)).toBe('runner mine provides no Runner');
  });

  it('types the runner host and the layer a runner returns', () => {
    type Member = NonNullable<Parameters<typeof makePlugin>[0]['runner']>;
    const runner = Layer.succeed(Runner, { open: () => Effect.die('unused') });
    expectTypeOf<(host: Pick<RunnerHost, 'data'>) => typeof runner>().toExtend<Member>();
    expectTypeOf<(host: { url: string }) => typeof runner>().not.toExtend<Member>();
    expectTypeOf<(host: RunnerHost) => string>().not.toExtend<Member>();
  });
});

describe('plugin settings layers', () => {
  const host = { data: '/unused', env: { AGENTGRAPH_X: 'secret' } };
  const limited = () =>
    makePlugin({
      name: 'limited',
      settingsSchema: Schema.Struct({ limit: Schema.Number, url: Schema.optionalKey(Schema.String) }),
      repoSettingsSchema: Schema.Struct({ limit: Schema.optionalKey(Schema.Number) }),
      on: { status: () => undefined },
    });

  it('refuses a plugin name that is not lowercase, and the engine name', async () => {
    const read = (name: string) =>
      readPlugins(undefined, {}, { builtins: [makePlugin({ name, on: { status: () => undefined } })] });
    await expect(read('Mine')).rejects.toThrow();
    await expect(read('engine')).rejects.toThrow();
    expect((await read('my-plugin_2')).origins).toEqual({ 'my-plugin_2': 'shipped' });
  });

  it('lets a host plugin shadow a shipped one, never a repo plugin', async () => {
    const dir = await makePluginDir({ 'plugins/b.ts': hook('b') });
    const shipped = makePlugin({ name: 'b', on: { status: () => undefined } });
    expect((await readPlugins(dir, {}, { builtins: [shipped], origin: 'host' })).origins).toEqual({ b: 'host' });
    await expect(readPlugins(dir, {}, { builtins: [shipped], origin: 'repo' })).rejects.toThrow(
      'plugin b already defined in'
    );
  });

  it('removes a plugin only from the host layer', async () => {
    const shipped = makePlugin({ name: 'b', on: { status: () => undefined } });
    expect((await readPlugins(undefined, { b: false }, { builtins: [shipped] })).hooks).toEqual([]);
    await expect(readPlugins(undefined, {}, { builtins: [shipped], listed: { b: false } })).rejects.toThrow(
      'plugins.b: only host settings remove a plugin'
    );
  });

  it('merges the repo layer under the host layer per key, and checks the repo layer by its own schema', async () => {
    const read = (repo: Record<string, unknown>, hostSettings: Record<string, unknown>) =>
      readPlugins(undefined, hostSettings, { builtins: [limited()], listed: repo }).then(
        r => r.hooks[0]!.context(host).settings
      );
    expect(await read({ limited: { limit: 2 } }, { limited: { limit: 5, url: 'http://h' } })).toEqual({
      limit: 5,
      url: 'http://h',
    });
    expect(await read({ limited: { limit: 2 } }, { limited: { url: 'http://h' } })).toEqual({
      limit: 2,
      url: 'http://h',
    });
    await expect(read({ limited: { limit: 2, url: 'http://r' } }, {})).rejects.toThrow();
    const plain = makePlugin({ name: 'plain', settingsSchema: Schema.Struct({}), on: { status: () => undefined } });
    await expect(readPlugins(undefined, {}, { builtins: [plain], listed: { plain: {} } })).rejects.toThrow(
      'plugins.plain: a repo graph cannot set plain'
    );
  });

  it('merges the instance layer over the host graph per key, the same way as host over repo', async () => {
    const read = (graph: Record<string, unknown>, instance: Record<string, unknown>) =>
      readPlugins(undefined, instance, { builtins: [limited()], origin: 'host', listed: graph }).then(
        r => r.hooks[0]!.context(host).settings
      );
    expect(await read({ limited: { limit: 2, url: 'http://graph' } }, { limited: { limit: 5 } })).toEqual({
      limit: 5,
      url: 'http://graph',
    });
    expect(
      (
        await readPlugins(
          undefined,
          { limited: false },
          { builtins: [limited()], origin: 'host', listed: { limited: { limit: 2 } } }
        )
      ).hooks
    ).toEqual([]);
  });

  it('gives each env name one owner and a repo plugin no env', async () => {
    const owner = (name: string) => makePlugin({ name, env: ['AGENTGRAPH_X'], on: { status: () => undefined } });
    await expect(readPlugins(undefined, {}, { builtins: [owner('a'), owner('b')] })).rejects.toThrow(
      'env AGENTGRAPH_X belongs to plugin a'
    );
    const shipped = await readPlugins(undefined, {}, { builtins: [owner('a')] });
    expect(Redacted.value(shipped.hooks[0]!.context(host).env.AGENTGRAPH_X!)).toBe('secret');
    expect(shipped.env).toEqual(['AGENTGRAPH_X']);
    const dir = await makePluginDir({
      'plugins/r.ts': hook('r').replace("name: 'r',", "name: 'r', env: ['AGENTGRAPH_X'],"),
    });
    const repo = await readPlugins(dir, {}, { origin: 'repo' });
    expect(repo.hooks[0]!.context(host).env).toEqual({});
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
    const { watches } = await readPlugins(undefined, { watcher: { limit: 3 } }, { builtins: [watcher] });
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
