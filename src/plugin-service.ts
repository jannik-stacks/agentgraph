import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { asSchema, type Tool } from 'ai';
import { Effect, Redacted, Schema, type SchemaAST } from 'effect';
import { isRecord } from './meta.ts';
import {
  parseSettings,
  readPluginEnv,
  type HookContext,
  type makePlugin,
  type PluginContext,
  type ToolContext,
  type WatchContext,
  type WatchInstance,
} from './plugin.ts';
import { makePriceUsd, readPricesPath } from './prices.ts';
import { parseJson, readFileUnder, writeFileUnder } from './read.ts';
import { hookKinds, SchemaDocument, type AskFields, type PluginManifest, type ServiceLine } from './remote-plugin.ts';
import { readRequestBody } from './tools.ts';

type Definition = ReturnType<typeof makePlugin<unknown>>;

const notNull = { type: ['object', 'array', 'string', 'number', 'boolean'] };

const replaceNotNull = (value: unknown): unknown =>
  isDeepStrictEqual(value, { not: { type: 'null' } })
    ? notNull
    : Array.isArray(value)
      ? value.map(replaceNotNull)
      : isRecord(value)
        ? Object.fromEntries(Object.entries(value).map(([key, v]) => [key, replaceNotNull(v)]))
        : value;

const findLoss = (ast: SchemaAST.AST, path: string): string | undefined => {
  if (ast.checks?.some(check => !check.annotations?.toJsonSchema)) return `${path} has a filter without JSON Schema`;
  if (ast.encoding && !(ast._tag === 'Objects' && ast.encoding.every(link => link.to._tag === 'Objects')))
    return `${path} transforms its value, such as a decoding default`;
  const children =
    ast._tag === 'Objects'
      ? ast.propertySignatures.map(p => [p.type, `${path}.${String(p.name)}`] as const)
      : ast._tag === 'Union' || ast._tag === 'Arrays'
        ? [...('types' in ast ? ast.types : [...ast.elements, ...ast.rest])].map(type => [type, path] as const)
        : [];
  for (const [child, at] of children) {
    const loss = findLoss(child, at);
    if (loss) return loss;
  }
  return undefined;
};

const toDocument = (schema: Schema.Top, where: string) => {
  const loss = findLoss(schema.ast, where);
  if (loss) throw new Error(`${loss}; JSON Schema cannot express it, so restate it`);
  return Schema.decodeUnknownSync(SchemaDocument)(
    replaceNotNull(Schema.toJsonSchemaDocument(schema, { onExcessProperty: 'error' }))
  );
};

const Body = Schema.Struct({
  call: Schema.String,
  ask: Schema.optionalKey(Schema.Int),
  value: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(Schema.Unknown),
  repo: Schema.optionalKey(Schema.String),
  meta: Schema.optionalKey(Schema.Unknown),
  key: Schema.optionalKey(Schema.Unknown),
});

const describePlugin = async (plugin: Definition): Promise<PluginManifest> => {
  const engine = [
    ...(['studio', 'tracker', 'runner', 'auth', 'syntax'] as const).filter(member => plugin[member]),
    ...Object.keys(plugin.triggers ?? {}).map(key => `trigger ${key}`),
  ];
  if (engine.length)
    throw new Error(
      `plugin ${plugin.name}: ${engine.join(', ')} run in the engine; list it in agentgraph.config.ts, and serve its tools and hooks as a second plugin`
    );
  return {
    name: plugin.name,
    env: plugin.env ?? [],
    ...(plugin.settingsSchema && { settings: toDocument(plugin.settingsSchema, `plugin ${plugin.name} settings`) }),
    tools: Object.fromEntries(
      await Promise.all(
        Object.entries((plugin.tools ?? {}) as Record<string, Tool>).map(async ([name, t]) => [
          name,
          { description: t.description ?? name, inputSchema: await asSchema(t.inputSchema).jsonSchema },
        ])
      )
    ),
    hooks: hookKinds.filter(kind => plugin.on?.[kind]),
    ...(plugin.watch && { watch: true }),
    ...(plugin.key && { key: toDocument(plugin.key, `plugin ${plugin.name} key`) }),
    ...(plugin.claims && {
      claims: plugin.claims.map(({ at, key, schema }) => ({
        at,
        key,
        schema: toDocument(schema, `plugin ${plugin.name} key ${key} in ${at}`),
      })),
    }),
    ...(plugin.data && {
      data: { ...plugin.data, schema: toDocument(plugin.data.schema, `plugin ${plugin.name} data`) },
    }),
  };
};

const [module, mode] = process.argv.slice(2);
if (!module) throw new Error('usage: plugin-service <module> [--manifest]');
const args = process.env.AGENTGRAPH_PLUGIN_ARGS;
const exported = (await import(module.includes(':') ? module : pathToFileURL(module).href)).default as
  | Definition
  | ((args: unknown) => Definition);
const definition =
  typeof exported === 'function'
    ? exported(args && parseJson(Schema.Unknown, args, 'AGENTGRAPH_PLUGIN_ARGS'))
    : exported;
const manifest = await describePlugin(definition);
if (mode === '--manifest') {
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  process.exit(0);
}

const settings = parseJson(
  Schema.Unknown,
  process.env.AGENTGRAPH_PLUGIN_SETTINGS ?? '{}',
  'AGENTGRAPH_PLUGIN_SETTINGS'
);
const secret = process.env.AGENTGRAPH_PLUGIN_SECRET;
const priceUsd = makePriceUsd(Effect.runSync(Effect.orDie(readPricesPath)));
for (const name of [
  'AGENTGRAPH_PLUGIN_SETTINGS',
  'AGENTGRAPH_PLUGIN_ARGS',
  'AGENTGRAPH_PLUGIN_SECRET',
  'AGENTGRAPH_PRICES',
])
  delete process.env[name];
const dir = process.cwd();
const env = Effect.runSync(Effect.orDie(readPluginEnv(manifest.env)));
const files = {
  dir,
  read: (path: string) => readFileUnder(dir, path),
  write: (path: string, text: string) => writeFileUnder(dir, path, text),
};
const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

const base: PluginContext<unknown> = {
  settings: definition.settingsSchema && parseSettings(definition.settingsSchema, settings, manifest.name),
  env: Object.fromEntries(Object.entries(env).map(([name, value]) => [name, Redacted.make(value)])),
  files,
  log: message => console.error(`${manifest.name}: ${message}`),
};
type Context = ToolContext<unknown, unknown> &
  HookContext<unknown, unknown> &
  Pick<WatchContext<unknown>, 'readInstances' | 'deliver'>;
type Route = (input: unknown, context: Context, call: string) => unknown;
const routes = new Map<string, Route>([
  ...Object.entries((definition.tools ?? {}) as Record<string, Tool>).map(([name, t]): [string, Route] => [
    `/tools/${name}`,
    async (input, context, call) => {
      const parsed = await asSchema(t.inputSchema).validate!(input);
      if (!parsed.success) throw parsed.error;
      return t.execute!(parsed.value, { toolCallId: call, messages: [], abortSignal: context.signal, context });
    },
  ]),
  ...hookKinds.flatMap((kind): [string, Route][] => {
    const run = definition.on?.[kind] as Route | undefined;
    return run ? [[`/hooks/${kind}`, run]] : [];
  }),
  ...(definition.watch
    ? [
        [
          '/watch',
          async (_: unknown, context: Context) => {
            const stop = await definition.watch!(context);
            await new Promise(resolve => context.signal.addEventListener('abort', resolve, { once: true }));
            await stop();
          },
        ] as [string, Route],
      ]
    : []),
]);

const server = createServer(async (request, response) => {
  if (secret && request.headers.authorization !== `Bearer ${secret}`) return void response.writeHead(401).end();
  const path = new URL(request.url ?? '/', 'http://plugin').pathname;
  if (request.method === 'GET' && path === '/manifest')
    return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(manifest));
  const text = request.method === 'POST' ? await readRequestBody(request, 16 * 1024 * 1024) : undefined;
  if (text === undefined) return void response.writeHead(400).end();
  const body = (() => {
    try {
      return parseJson(Body, text, path);
    } catch {
      return undefined;
    }
  })();
  if (!body) return void response.writeHead(400).end();
  if (path === '/answers') {
    const waiting = pending.get(`${body.call}/${body.ask}`);
    pending.delete(`${body.call}/${body.ask}`);
    if (body.error === undefined) waiting?.resolve(body.value);
    else waiting?.reject(new Error(body.error));
    return void response.writeHead(204).end();
  }
  const found = routes.get(path);
  if (!found) return void response.writeHead(404).end();
  const send = (line: ServiceLine) => response.write(`${JSON.stringify(line)}\n`);
  const controller = new AbortController();
  response.on('close', () => controller.abort(new Error('the engine closed the call')));
  let asks = 0;
  const ask = (fields: AskFields) =>
    new Promise<never>((resolve, reject) => {
      const id = asks++;
      pending.set(`${body.call}/${id}`, { resolve: resolve as (value: unknown) => void, reject });
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      send({ ask: id, ...fields } as ServiceLine);
    });
  const context: Context & { priceUsd: typeof priceUsd } = {
    ...base,
    repo: body.repo ?? '',
    signal: controller.signal,
    abortSignal: controller.signal,
    meta: { read: () => body.meta as ReturnType<HookContext['meta']['read']> },
    key: body.key !== undefined && definition.key ? Schema.decodeUnknownSync(definition.key)(body.key) : body.key,
    data: {
      read: async owner => {
        const value = await ask({ op: 'readData', ...(owner !== undefined && { owner }) });
        return (owner ?? manifest.name) === manifest.name && value !== undefined && definition.data
          ? Schema.decodeUnknownSync(definition.data.schema)(value)
          : value;
      },
      write: async value =>
        ask({
          op: 'writeData',
          value: definition.data ? Schema.encodeUnknownSync(definition.data.schema)(value) : value,
        }),
    },
    claim: (at, name, key, step) => ask({ op: 'readClaim', at, name, key, ...(step !== undefined && { step }) }),
    tracker: { searchIssues: (query, options) => ask({ op: 'searchIssues', query, ...(options && { options }) }) },
    write: (issue, proposal) => ask({ op: 'write', issue, proposal }),
    readInstances: async () =>
      ((await ask({ op: 'readInstances' })) as Omit<WatchInstance, 'files' | 'readEvents'>[]).map(i => ({
        ...i,
        files,
        readEvents: since => ask({ op: 'readEvents', instance: i.name, since }),
      })),
    deliver: delivery => ask({ op: 'deliver', ...delivery }),
    readFile: ref =>
      ask({ op: 'readFile', ref }).then((file: { type: 'image/png' | 'image/jpeg'; bytes: string }) => ({
        type: file.type,
        bytes: Buffer.from(file.bytes, 'base64'),
      })),
    priceUsd,
  };
  response.writeHead(200, { 'content-type': 'application/x-ndjson' });
  try {
    const result = await found(body.input, context, body.call);
    response.end(`${JSON.stringify({ done: true, result })}\n`);
  } catch (error) {
    response.end(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`);
  }
});

const port = process.env.AGENTGRAPH_PLUGIN_PORT;
server.listen(Number(port ?? 0), port === undefined ? '127.0.0.1' : '0.0.0.0', () => {
  const address = server.address();
  if (address && typeof address !== 'string') process.stdout.write(`${JSON.stringify({ port: address.port })}\n`);
});
if (port === undefined) process.stdin.on('end', () => process.exit(0)).resume();
