import { execFileSync } from 'node:child_process';
import { access, mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { ConfigProvider, Effect, Redacted, Schema } from 'effect';
import config from '../examples/plugins/trackers/agentgraph.config.ts';
import { loadGraph } from '../src/folder.ts';
import { Rpc } from 'effect/rpc';
import {
  definePlugin,
  ListRunRecords,
  PageData,
  ReadEvents,
  ReadRunFacts,
  readPlugins,
  type RunnerHost,
} from '../src/plugin.ts';
import { readPluginEnv } from '../src/read.ts';
import { makeJsonSchema } from '../src/define.ts';
import { git, github } from '../src/plugins/index.ts';
import { OpenWorkspace, CloseWorkspace, type RunRecordView } from '../src/requests.ts';
import { OpenCheckout } from '../src/plugins/git/workspace.ts';
import workspacePlugin from '../src/plugins/workspace.ts';
import { makeProcessArgs } from '../src/serve.ts';
import { whyRunnerRefuses } from '../src/services.ts';
import { makeTestGraph } from './fixtures.ts';
import { makeRun, makeIssueSubject, makeTestContext, unusedCall } from './kit.ts';
import { makeInstanceHost } from '../src/engine.ts';
import { makePageHost } from '../studio/plugins.ts';
import { makeDraftTool } from '../src/plugins/drafts.ts';
import { makeOutcomeTools } from '../src/plugins/outcomes.ts';

const pluginModule = pathToFileURL(join(import.meta.dirname, '../src/plugin.ts')).href;

const Limit = Schema.Struct({ limit: Schema.Finite });
const Query = Schema.Struct({ query: Schema.String });

const search = (name = 'search', toolName = 'issues') =>
  definePlugin({
    name,
    keys: { [name]: Limit },
    tools: { [toolName]: { description: 'Search issues', input: Query, run: async ({ query }) => query } },
  });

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

const hook = (name: string, env?: string[]) =>
  definePlugin({ name, ...(env && { env }), hooks: { 'session.checked': async () => undefined } });

it('orders hooks by the plugins list', async () => {
  const loaded = await readPlugins([hook('d'), hook('a'), hook('c'), hook('b')]);
  expect(loaded.hooks.map(h => h.plugin)).toEqual(['d', 'a', 'c', 'b', 'git', 'workflow']);
});

const setField = Rpc.make('github.setField');

it('fails the load on a request with two handlers', async () => {
  const rival = definePlugin({
    name: 'rival',
    handles: [setField],
    hooks: { 'github.setField': async () => undefined },
  });
  await expect(readPlugins([rival, github()])).rejects.toThrow(
    'github.setField takes one handler, but plugin rival and plugin github both handle it'
  );
});

it('offers the github tracker tools and the github key with ensure on steps', async () => {
  const loaded = await readPlugins([github()]);
  expect(Object.keys(loaded.tools)).toEqual([
    ...['openPr', 'comment', 'label', 'react', 'field', 'issue', 'merge'].map(t => `github.${t}`),
    'git.push',
    ...['ask', 'back', 'start', 'tell'].map(t => `workflow.${t}`),
  ]);
  const ensure = ['openPr', 'comment', 'label'];
  expect(Schema.decodeUnknownSync(loaded.keys.step!.github!.schema)({ ensure })).toEqual({ ensure });
});

it('loads settings under a hyphenated plugin name', async () => {
  const loaded = await readCheckedPlugins([search('pr-img')], { 'pr-img': { limit: 10 } });
  expect(loaded.contexts['pr-img']!({ data: '/unused', env: {} }).settings).toEqual({ limit: 10 });
  expect(Object.keys(loaded.tools).filter(t => t.startsWith('pr-img.'))).toEqual(['pr-img.issues']);
});

const externalSource = `
import { Schema } from 'effect';
import { definePlugin } from '@jannik-stacks/agi/plugins';
export const Input = Schema.Struct({ query: Schema.String });
export const getScalar = async () => (await import('effect/Schema')).String;
export default definePlugin({ name: 'external', keys: { external: Input }, tools: {
  issues: { description: 'Search', input: Input, run: async input => input },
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
const { github, ReadTracker } = await import('@jannik-stacks/agi/trackers');
const { openRequests, instancesChanged } = await readPlugins([myFolder()]);
const tracker = { plugin: 'my-folder', dir: '/t' };
const read = await openRequests('engine', { data: '/unused', env: {}, tracker }).call(ReadTracker, undefined);
console.log(read.origin, github().name, Object.keys(instancesChanged));
`,
    ],
    { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } }
  );
  expect(picked.trim()).toBe("/t/origin.git github [ 'my-folder', 'git' ]");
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
await import(${JSON.stringify(pluginModule)});
const plugin = await import(${JSON.stringify(pathToFileURL(join(dir, 'external.ts')).href)});
console.log(JSON.stringify({
  isSharedEffect: plugin.Input.fields.query === Schema.String,
  isSharedLazy: await plugin.getScalar() === Schema.String,
  decoded: Schema.decodeUnknownSync(plugin.Input)({ query: 'retry' }),
  advertised: plugin.default.handles['tool.call'].tools.issues.input.required,
  local: plugin.local,
  cjs: plugin.cjsScalar && { isSharedEffect: plugin.cjsScalar === Schema.String },
}));
`,
      ],
      { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' }
    )
  );

describe('listed plugins', () => {
  it('reads a page through the store asks', async () => {
    const count = definePlugin({
      name: 'count',
      keys: { count: Schema.Struct({ label: Schema.String }) },
      page: {
        title: 'Count',
        schema: PageData,
        read: async ({ settings, call }): Promise<typeof PageData.Type> => {
          const runs = await call(ListRunRecords, {});
          const { trace } = await call(ReadRunFacts, { id: runs[0]!.id });
          const events = await call(ReadEvents, { cursor: '2026' });
          return {
            views: [
              { view: 'text', text: `${settings.label} ${runs.length} ${trace.length} ${events.length}` },
              { view: 'action', text: 'Say hi', action: 'say', input: { issue: 1, text: 'hi' } },
            ],
          };
        },
      },
    });
    const { pages } = await readCheckedPlugins([count], { count: { label: 'runs' } });
    const host = makeInstanceHost({ data: await mkdtemp(join(tmpdir(), 'page-')) });
    await mkdir(join(host.data, 'r1'));
    await writeFile(join(host.data, 'r1', 'run.json'), JSON.stringify(makeRun({ id: 'r1' })));
    const data = await pages.count!.read({
      data: host.data,
      env: {},
      call: makePageHost({ ...host, tracker: { readEvents: () => Effect.succeed([]) } }, 'count').call,
    });
    expect({ title: pages.count!.title, data }).toEqual({
      title: 'Count',
      data: {
        views: [
          { view: 'text', text: 'runs 1 0 0' },
          { view: 'action', text: 'Say hi', action: 'say', input: { issue: 1, text: 'hi' } },
        ],
      },
    });
  });

  it('loads engine packages for a plugin outside the clone without node_modules and shares Effect schemas', async () => {
    const dir = await makeDir({ 'external.ts': externalSource });
    await expect(access(join(dir, 'node_modules'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(readExternalPlugin(dir)).toEqual({
      isSharedEffect: true,
      isSharedLazy: true,
      decoded: { query: 'retry' },
      advertised: ['query'],
    });
  });

  it('keeps plugin packages local while sharing engine packages, subpaths and CommonJS imports', async () => {
    const dir = await makeDir({
      'external.ts':
        externalSource.replace("import { Schema } from 'effect';", "import * as Schema from 'effect/Schema';") +
        "export { marker as local, cjsScalar } from 'graph-only';",
      'node_modules/graph-only/package.json': '{"main":"index.cjs"}',
      'node_modules/graph-only/index.cjs': `
exports.marker = 'graph package';
exports.cjsScalar = require('effect/Schema').String;
`,
      'node_modules/effect/package.json': '{"type":"module","exports":{".":"./index.js","./Schema":"./index.js"}}',
      'node_modules/effect/index.js': 'throw new Error("graph Effect must not load");',
      'node_modules/@jannik-stacks/agi/package.json': '{"type":"module","exports":{"./plugins":"./index.js"}}',
      'node_modules/@jannik-stacks/agi/index.js': 'throw new Error("graph engine SDK must not load");',
    });
    expect(readExternalPlugin(dir)).toMatchObject({
      isSharedEffect: true,
      isSharedLazy: true,
      decoded: { query: 'retry' },
      local: 'graph package',
      cjs: { isSharedEffect: true },
    });
  });

  it('types a tool input and context and refuses input with an unknown key', async () => {
    const settings = Schema.Struct({ limit: Schema.NumberFromString });
    const plugin = definePlugin({
      name: 'search',
      keys: { search: settings },
      tools: {
        issues: {
          description: 'Search issues',
          input: Schema.Struct({ query: Schema.String }),
          run: async ({ query }, ctx) => {
            expectTypeOf(query).toEqualTypeOf<string>();
            expectTypeOf(ctx.keys.search.limit).toEqualTypeOf<number>();
            expectTypeOf(ctx.signal).toEqualTypeOf<AbortSignal>();
            expectTypeOf(ctx.run).toEqualTypeOf<typeof RunRecordView.Type>();
            return query;
          },
        },
      },
    });
    const registry = await readPlugins([plugin], { search: { limit: '3' } });
    const host = registry.openRequests('search', { data: '/unused', env: {} });
    await expect(
      registry.tools['search.issues']!.call({ id: 'r', session: 's', input: { query: 'cache', extra: true } }, host)
    ).rejects.toThrow('search.issues:');
  });

  it.each([
    ['unknown namespace', { search: { limit: 10 }, ghost: {} }, 'unknown plugin'],
    ['unknown setting', { search: { limit: 10, extra: true } }, 'extra'],
    ['invalid setting', { search: { limit: 'no' } }, 'plugins.search.limit'],
  ])('rejects %s', async (_name, settings, error) => {
    await expect(readCheckedPlugins([search()], settings)).rejects.toThrow(error);
  });

  it.each([['plugin name', search('search', 'other'), {}, 'plugin search is listed twice']])(
    'rejects a colliding %s',
    async (_name, second, more, error) => {
      await expect(readCheckedPlugins([search(), second], { search: { limit: 10 }, ...more })).rejects.toThrow(error);
    }
  );

  it('checks plugin settings in the graph and keeps tool schemas out of the graph data', async () => {
    const registry = await readCheckedPlugins([search()], { search: { limit: 10 } });
    expect(registry.contexts.search!({ data: '/unused', env: {} }).settings).toEqual({ limit: 10 });
    const dir = await makeDir({ 'settings.yaml': 'plugins: { search: { limit: 10 } }\n' });
    const graph = await Effect.runPromise(loadGraph(dir, [], undefined, [search()]));
    expect(JSON.stringify({ ...graph, registry: undefined })).not.toContain('Search issues');
  });

  it('accepts selected plugin tools without requiring a harness classification', async () => {
    const dir = await makeDir({
      'settings.yaml': 'plugins: { search: { limit: 10 } }\n',
      'agents/reader.md': '---\nharness: custom\ntools: [read, search.issues]\n---\n',
      'workflows/search.md': '---\non: issues\n---\n',
    });
    const graph = await Effect.runPromise(
      loadGraph(
        dir,
        [
          {
            name: 'custom',
            package: 'custom',
            classify: name => (name === 'read' ? 'read' : undefined),
            check: agent => (agent.tools.includes('search.issues') ? ['plugin tool reached harness check'] : []),
          },
        ],
        undefined,
        [...config.plugins, search()]
      )
    );
    expect(graph.agents.reader!.tools).toEqual(['read', 'search.issues']);
  });

  it('rejects settings on a plugin without a schema', async () => {
    await expect(readPlugins([hook('plain')], { plain: { limit: 1 } })).rejects.toThrow('no settingsSchema');
  });

  it('refuses a plugin name that is not lowercase, and the engine name', async () => {
    await expect(readPlugins([hook('Mine')])).rejects.toThrow();
    await expect(readPlugins([hook('engine')])).rejects.toThrow();
    expect(Object.keys((await readPlugins([hook('my-plugin_2')])).env)).toEqual([
      'my-plugin_2',
      'git',
      'workspace',
      'workflow',
    ]);
  });

  it('gives each plugin the env it declares, shared or not', async () => {
    const host = { data: '/unused', env: { AGENTGRAPH_X: 'secret' } };
    const loaded = await readPlugins([hook('a', ['AGENTGRAPH_X']), hook('b', ['AGENTGRAPH_X']), hook('c')]);
    expect(
      loaded.hooks.map(h => Redacted.value(loaded.contexts[h.plugin]!(host).env.AGENTGRAPH_X ?? Redacted.make('')))
    ).toEqual(['secret', 'secret', '', '', '']);
    expect(loaded.env).toEqual({
      a: ['AGENTGRAPH_X'],
      b: ['AGENTGRAPH_X'],
      c: [],
      git: [],
      workspace: [],
      workflow: [],
    });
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
    const advertised = makeJsonSchema(input) as Json;
    const decoded = Schema.decodeUnknownResult(input, { onExcessProperty: 'error' })(value);
    expect(advertised.$defs).toHaveProperty('Node');
    expect(matches(advertised, value)).toBe(decoded._tag === 'Success');
  });
});

describe('runner plugins', () => {
  const graph = { ...makeTestGraph('graph'), image: 'custom:1' };
  const writeConfig = async (runner: string) => {
    const dir = await makeDir({
      'agentgraph.config.ts': `import config from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../examples/plugins/trackers/agentgraph.config.ts')).href)};
import { Effect } from '${import.meta.resolve('effect')}';
import { definePlugin } from '${pathToFileURL(join(import.meta.dirname, '../src/plugin.ts')).href}';
export default { ...config, plugins: [...config.plugins, definePlugin({ name: 'mine', runner: () => ${runner} })] };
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
      "Effect.succeed( { open: () => Effect.die('unused'), whyRefused: graph => graph.image && 'mine runs no custom image' })"
    );
    expect(await why('local')).toBeUndefined();
    expect(await why('mine', config)).toBe('mine runs no custom image');
    expect(await why('github')).toBe('no runner plugin github; runners: local, box');
    expect(await why('box')).toContain('the box runner needs');
  });

  it('reports runner factory failures', async () => {
    expect(await why('mine', await writeConfig("Effect.fail(new Error('cannot open runner'))"))).toContain(
      'cannot open runner'
    );
    type RunnerFactory = NonNullable<Parameters<typeof definePlugin>[0]['runner']>;
    const runner = Effect.succeed({ open: () => Effect.die('unused') });
    expectTypeOf<(host: Pick<RunnerHost, 'data'>) => typeof runner>().toExtend<RunnerFactory>();
    expectTypeOf<(host: { url: string }) => typeof runner>().not.toExtend<RunnerFactory>();
    expectTypeOf<(host: RunnerHost) => string>().not.toExtend<RunnerFactory>();
  });
});

it('builds every shipped plugin a settings key can name', async () => {
  const root = join(import.meta.dirname, '..');
  const index = await readFile(join(root, 'src/plugins/index.ts'), 'utf8');
  const shipped = [...index.matchAll(/^import \w+ from '\.\/(\w+)\.ts';$/gm)].map(m => `src/plugins/${m[1]}.ts`);
  const { scripts } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  expect(shipped).toContain('src/plugins/git.ts');
  for (const path of shipped) expect(scripts.build.split(' ')).toContain(path);
});

it('adds the shipped git plugin when the list has none, also when settings serve it', async () => {
  const handler = async (...args: Parameters<typeof readPlugins>) =>
    (await readPlugins(...args)).handlers.get(OpenCheckout._tag)?.plugin;
  expect(await handler([])).toBe('git');
  expect(await handler([git()])).toBe('git');
  expect(await handler([], { git: { group: 'gitbox' } }, { launch: makeProcessArgs })).toBe('git');
});

it('adds no git plugin when a listed plugin already opens workspaces', async () => {
  const other = definePlugin({
    name: 'other',
    handles: [OpenWorkspace],
    hooks: {
      'workspace.open': async () => ({
        dir: '/w',
        input: '/i',
        lease: 'opaque-test-lease',
      }),
    },
  });
  const registry = await readPlugins([other]);
  expect([registry.handlers.get(OpenWorkspace._tag)?.plugin, Object.keys(registry.env)]).toEqual([
    'other',
    ['other', 'workflow'],
  ]);
});

it('distinguishes explicit workspace owners from automatic Git preparation without an owner-name switch', async () => {
  const defaults = await readPlugins([]);
  expect(defaults.implicitWorkspace).toBe(true);
  const declared = await readPlugins([git(), workspacePlugin]);
  expect(declared.implicitWorkspace).toBe(false);
  expect(declared.handlers.get(OpenCheckout._tag)?.plugin).toBe('git');
  expect(declared.handlers.get(OpenWorkspace._tag)?.plugin).toBe('workspace');
  const picked = await readPlugins([], undefined, {
    picks: { [OpenWorkspace._tag]: 'workspace', [CloseWorkspace._tag]: 'workspace' },
  });
  expect(picked.implicitWorkspace).toBe(false);
  expect((await readPlugins([], { workspace: {} })).implicitWorkspace).toBe(false);
  const dir = await makeDir({
    'workspace.ts': `export { default } from ${JSON.stringify(new URL('../src/plugins/workspace.ts', import.meta.url).href)};`,
  });
  const configured = await readPlugins([], { './workspace.ts': {} }, { dir });
  expect(configured.implicitWorkspace).toBe(false);
  expect(configured.handlers.get(OpenWorkspace._tag)?.plugin).toBe('workspace');
  await expect(readPlugins([workspacePlugin, { ...workspacePlugin, name: 'rival' }])).rejects.toThrow(
    'workspace.open takes one handler'
  );
});

it('refuses source and start drafts on a managed workspace before saving an unsupported effect', async () => {
  const dir = await makeDir({});
  const run = makeRun({
    id: 'managed',
    status: 'running',
    attempt: 'active',
    subject: makeIssueSubject(7),
    workspace: { owner: 'documents', dir: '/work' },
  });
  const tool = makeDraftTool('Start work', Schema.Struct({ workflow: Schema.String }), input => ({
    kind: 'run',
    ...input,
    issue: 7,
  }));
  await expect(tool.run({ workflow: 'issue' }, { run, files: { dir } })).rejects.toThrow(
    'workspace does not yet support'
  );
  const context = makeTestContext();
  await expect(
    makeOutcomeTools({ plugin: 'folder', open: () => undefined }).comment.run(
      { body: 'Post this' },
      {
        run,
        files: { ...context.files, dir },
        call: unusedCall,
      }
    )
  ).rejects.toThrow('source drafts for this workspace');
  await expect(access(join(dir, 'drafts'))).rejects.toThrow();
});
