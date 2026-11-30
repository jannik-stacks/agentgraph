import { once } from 'node:events';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { asSchema, type Tool } from 'ai';
import { Effect, Predicate, Redacted, Schema, type SchemaAST } from 'effect';
import { isRecord } from './meta.ts';
import {
  parseSettings,
  readPluginEnv,
  type HookContext,
  type makePlugin,
  type PageHost,
  type PluginContext,
  type ToolContext,
  type WatchContext,
  type WatchInstance,
} from './plugin.ts';
import { makePriceUsd, readPricesPath } from './prices.ts';
import { parseJson, readFileUnder, writeFileUnder } from './read.ts';
import { hookKinds, SchemaDocument, type AskFields, type PluginManifest, type ServiceLine } from './remote-plugin.ts';
import { readRequestBody } from './tools.ts';
import { type Binding, readFailure, RequestFailure, runRequest } from './requests.ts';
import { Subject } from './event.ts';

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
  return children.map(([child, at]) => findLoss(child, at)).find(Boolean);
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
  failure: Schema.optionalKey(Schema.Unknown),
  input: Schema.optionalKey(Schema.Unknown),
  repo: Schema.optionalKey(Schema.String),
  meta: Schema.optionalKey(Schema.Unknown),
  key: Schema.optionalKey(Schema.Unknown),
  caller: Schema.optionalKey(Schema.String),
  subject: Schema.optionalKey(Schema.NullOr(Subject)),
  operation: Schema.optionalKey(Schema.String),
  handled: Schema.optionalKey(Schema.Array(Schema.String)),
});

const describePlugin = async (plugin: Definition): Promise<PluginManifest> => {
  const engine = [
    ...(['tracker', 'runner', 'syntax'] as const).filter(field => plugin[field]),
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
    ...(plugin.page && {
      page: { ...plugin.page, schema: toDocument(plugin.page.schema, `plugin ${plugin.name} page`) },
    }),
    ...(plugin.needs && { needs: plugin.needs }),
    ...(plugin.handles && {
      handles: Object.fromEntries(Object.entries(plugin.handles).map(([r, h]) => [r, h.digest])),
    }),
  };
};

const [module, mode] = process.argv.slice(2);
if (!module) throw new Error('usage: plugin-service <module> [--manifest]');
const args = process.env.AGENTGRAPH_PLUGIN_ARGS;
const exported = (await import(module.includes(':') ? module : pathToFileURL(module).href)).default as
  | Definition
  | ((args: unknown) => Definition);
const definition = typeof exported === 'function' ? exported(args && JSON.parse(args)) : exported;
const manifest = await describePlugin(definition);
if (mode === '--manifest') {
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  process.exit(0);
}

const settings: unknown = JSON.parse(process.env.AGENTGRAPH_PLUGIN_SETTINGS ?? '{}');
const secret = process.env.AGENTGRAPH_PLUGIN_SECRET;
const port = process.env.AGENTGRAPH_PLUGIN_PORT;
if (port !== undefined && !secret)
  throw new Error('AGENTGRAPH_PLUGIN_PORT listens on all interfaces; set AGENTGRAPH_PLUGIN_SECRET too');
const priceUsd = makePriceUsd(Effect.runSync(Effect.orDie(readPricesPath)));
for (const name of ['PLUGIN_SETTINGS', 'PLUGIN_ARGS', 'PLUGIN_SECRET', 'PRICES'])
  delete process.env[`AGENTGRAPH_${name}`];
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
type Context = ToolContext<unknown, unknown> & HookContext<unknown, unknown> & WatchContext<unknown> & PageHost;
type Route = (input: unknown, context: Context, call: string) => unknown;
const watchUntilClosed: Route = (_, context) =>
  definition.watch!(context).then(stop => once(context.signal, 'abort').then(stop));
const readPage: Route = async (_, context) =>
  Schema.encodeUnknownSync(definition.page!.schema)(await definition.page!.read(context));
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
  ...Object.entries(definition.handles ?? {}).map(([request, { hook }]): [string, Route] => [
    `/requests/${request}`,
    hook as Route,
  ]),
  ...(definition.watch ? [['/watch', watchUntilClosed] as const] : []),
  ...(definition.page ? [['/page', readPage] as const] : []),
]);

const server = createServer(async (request, response) => {
  if (secret && request.headers.authorization !== `Bearer ${secret}`) return void response.writeHead(401).end();
  const path = new URL(request.url ?? '/', 'http://plugin').pathname;
  if (request.method === 'GET' && path === '/manifest')
    return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(manifest));
  const text = request.method === 'POST' ? await readRequestBody(request, 16 * 1024 * 1024) : undefined;
  if (text === undefined) return void response.writeHead(400).end();
  const body = await Promise.resolve(text)
    .then(t => parseJson(Body, t, path))
    .catch(() => undefined);
  if (!body) return void response.writeHead(400).end();
  if (path === '/answers') {
    const waiting = pending.get(`${body.call}/${body.ask}`);
    pending.delete(`${body.call}/${body.ask}`);
    if (body.error === undefined) waiting?.resolve(body.value);
    else if (body.failure === undefined) waiting?.reject(new Error(body.error));
    else waiting?.reject(new RequestFailure(body.error, body.failure));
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
  const { caller, subject, operation, handled } = body;
  if (/^\/(hooks|requests)\//.test(path) && [caller, subject, operation, handled].includes(undefined))
    return void response.writeHead(400).end();
  const context: Context & { priceUsd: typeof priceUsd } = {
    ...base,
    ...({ caller, subject: subject ?? undefined, operation, handled } as Binding & Pick<Context, 'handled'>),
    need: (request, payload, schema) =>
      runRequest(`${request} from plugin ${manifest.name}`, schema, 'encode', payload, encoded =>
        ask({ op: 'need', request, payload: encoded })
      ),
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
      ((await ask({ op: 'readInstances' })) as WatchInstance[]).map(i => ({
        ...i,
        files,
        readEvents: () => Promise.reject(new Error('readEvents is open to the tracker only')),
      })),
    deliver: delivery => ask({ op: 'deliver', ...delivery }),
    readRuns: () => ask({ op: 'readRuns' }),
    readRun: run => ask({ op: 'readRun', run }),
    readEvents: since => ask({ op: 'readEvents', since }),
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
    if (Predicate.hasProperty(result, Symbol.asyncIterator)) {
      send({ stream: true });
      for await (const item of result as AsyncIterable<unknown>) {
        if (controller.signal.aborted) break;
        send({ item });
      }
      return void response.end(`${JSON.stringify({ done: true })}\n`);
    }
    response.end(`${JSON.stringify({ done: true, result })}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    response.end(`${JSON.stringify({ error: message, ...readFailure(error) })}\n`);
  }
});

server.listen(Number(port ?? 0), port === undefined ? '127.0.0.1' : '0.0.0.0', () => {
  const address = server.address();
  if (address && typeof address !== 'string') process.stdout.write(`${JSON.stringify({ port: address.port })}\n`);
});
if (port === undefined) process.stdin.on('end', () => process.exit(0)).resume();
