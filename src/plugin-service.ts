import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { asSchema, type Tool } from 'ai';
import { Effect, Schema } from 'effect';
import { isRecord } from './meta.ts';
import {
  readPluginEnv,
  readPlugins,
  type HookContext,
  type makePlugin,
  type PluginContext,
  type ToolContext,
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

const toDocument = (schema: Schema.Top) =>
  Schema.decodeUnknownSync(SchemaDocument)(
    replaceNotNull(Schema.toJsonSchemaDocument(schema, { onExcessProperty: 'error' }))
  );

const Body = Schema.Struct({
  call: Schema.String,
  ask: Schema.optionalKey(Schema.Int),
  value: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(Schema.Unknown),
  repo: Schema.optionalKey(Schema.String),
  meta: Schema.optionalKey(Schema.Unknown),
});

const describePlugin = async (plugin: Definition): Promise<PluginManifest | { name: string; engine: string[] }> => {
  const engine = [
    ...(['studio', 'tracker', 'runner', 'auth', 'syntax', 'watch'] as const).filter(member => plugin[member]),
    ...Object.entries(plugin.triggers ?? {}).flatMap(([key, t]) => (t.match || t.columns ? [`trigger ${key}`] : [])),
  ];
  const served = [...Object.keys(plugin.tools ?? {}), ...hookKinds.filter(kind => plugin.on?.[kind])];
  if (engine.length && served.length)
    throw new Error(
      `plugin ${plugin.name}: ${engine.join(', ')} run in the engine and ${served.join(', ')} in a plugin service; split it into two plugins`
    );
  if (engine.length) return { name: plugin.name, engine };
  return {
    name: plugin.name,
    env: plugin.env ?? [],
    ...(plugin.settingsSchema && { settings: toDocument(plugin.settingsSchema) }),
    triggers: Object.fromEntries(
      Object.entries(plugin.triggers ?? {}).map(([key, t]) => [key, toDocument(t.settingsSchema)])
    ),
    tools: Object.fromEntries(
      await Promise.all(
        Object.entries((plugin.tools ?? {}) as Record<string, Tool>).map(async ([name, t]) => [
          name,
          { description: t.description ?? name, inputSchema: await asSchema(t.inputSchema).jsonSchema },
        ])
      )
    ),
    hooks: hookKinds.filter(kind => plugin.on?.[kind]),
  };
};

const [module, mode] = process.argv.slice(2);
if (!module) throw new Error('usage: plugin-service <module> [--manifest]');
const definition = (await import(module.includes(':') ? module : pathToFileURL(module).href)).default as Definition;
const manifest = await describePlugin(definition);
if (mode === '--manifest') {
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  process.exit(0);
}
if ('engine' in manifest) throw new Error(`plugin ${manifest.name}: ${manifest.engine.join(', ')} run in the engine`);

const settings = parseJson(
  Schema.Unknown,
  process.env.AGENTGRAPH_PLUGIN_SETTINGS ?? '{}',
  'AGENTGRAPH_PLUGIN_SETTINGS'
);
const secret = process.env.AGENTGRAPH_PLUGIN_SECRET;
const priceUsd = makePriceUsd(Effect.runSync(Effect.orDie(readPricesPath)));
for (const name of ['AGENTGRAPH_PLUGIN_SETTINGS', 'AGENTGRAPH_PLUGIN_SECRET', 'AGENTGRAPH_PRICES'])
  delete process.env[name];
const dir = process.cwd();
const host = { data: dir, env: Effect.runSync(Effect.orDie(readPluginEnv(manifest.env))) };
const registry = await readPlugins(
  undefined,
  { [manifest.name]: settings },
  { builtins: [definition], origin: 'host' }
);
const files = {
  dir,
  read: (path: string) => readFileUnder(dir, path),
  write: (path: string, text: string) => writeFileUnder(dir, path, text),
};
const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

type Route = {
  base: PluginContext<unknown>;
  run: (input: unknown, context: ToolContext<unknown> & HookContext<unknown>, call: string) => unknown;
};
const routes = new Map<string, Route>([
  ...Object.entries(registry.tools).map(([name, entry]): [string, Route] => [
    `/tools/${name}`,
    {
      base: entry.context(host),
      run: async (input, context, call) => {
        const parsed = await asSchema(entry.tool.inputSchema).validate!(input);
        if (!parsed.success) throw parsed.error;
        return entry.tool.execute!(parsed.value, {
          toolCallId: call,
          messages: [],
          abortSignal: context.signal,
          context,
        });
      },
    },
  ]),
  ...registry.hooks.flatMap(hook =>
    hookKinds.flatMap((kind): [string, Route][] => {
      const run = hook[kind] as ((input: unknown, context: unknown) => unknown) | undefined;
      return run ? [[`/hooks/${kind}`, { base: hook.context(host), run }]] : [];
    })
  ),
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
  const context: ToolContext<unknown> & HookContext<unknown> & { priceUsd: typeof priceUsd } = {
    ...found.base,
    files,
    repo: body.repo ?? '',
    signal: controller.signal,
    abortSignal: controller.signal,
    meta: { read: () => body.meta as ReturnType<HookContext['meta']['read']> },
    tracker: { searchIssues: (query, options) => ask({ op: 'searchIssues', query, ...(options && { options }) }) },
    write: (issue, proposal) => ask({ op: 'write', issue, proposal }),
    readFile: ref =>
      ask({ op: 'readFile', ref }).then((file: { type: 'image/png' | 'image/jpeg'; bytes: string }) => ({
        type: file.type,
        bytes: Buffer.from(file.bytes, 'base64'),
      })),
    priceUsd,
  };
  response.writeHead(200, { 'content-type': 'application/x-ndjson' });
  try {
    const result = await found.run(body.input, context, body.call);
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
