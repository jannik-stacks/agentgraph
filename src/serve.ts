import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { createServer, request as sendRequest } from 'node:http';
import { registerHooks } from 'node:module';
import { dirname, extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  Effect,
  Exit,
  type JsonSchema,
  Layer,
  Record,
  Schema,
  Scope,
  type SchemaAST,
  SchemaRepresentation,
  Stream,
  Struct,
} from 'effect';
import { FetchHttpClient, HttpRouter } from 'effect/http';
import { Rpc, RpcClient, RpcClientError, RpcGroup, RpcSerialization, RpcServer } from 'effect/rpc';
import { type definePlugin, makeWatch, type RequestHook, type RequestHost } from './define.ts';
import { Subject } from './event.ts';
import { keyLocations } from './keys.ts';
import { isRecord } from './meta.ts';
import { parseJson } from './read.ts';
import { readDigest, RequestFailure, runRequest, sent } from './requests.ts';
import { dockerRunArgs, sandboxImage } from './types.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    const local = {
      '@jannik-stacks/agi/plugins': 'plugin',
      '@jannik-stacks/agi/trackers': 'trackers',
      '@jannik-stacks/agi/runners': 'runners',
    }[specifier];
    if (local)
      return { url: new URL(`./${local}${extname(import.meta.filename)}`, import.meta.url).href, shortCircuit: true };
    if (['effect', 'ai', 'jose'].some(name => specifier === name || specifier.startsWith(`${name}/`))) {
      if (context.conditions.includes('require')) return { url: import.meta.resolve(specifier), shortCircuit: true };
      return nextResolve(specifier, { ...context, parentURL: import.meta.url });
    }
    return nextResolve(specifier, context);
  },
});

type DefinedPlugin = ReturnType<typeof definePlugin>;
type WireRun = (payload: unknown, headers: Readonly<Record<string, string>>, signal: AbortSignal) => Promise<unknown>;
type WireRequests = Record.ReadonlyRecord<string, { stream?: true }>;

const SchemaDocument = Schema.declare(
  (value): value is JsonSchema.Document<'draft-2020-12'> => isRecord(value) && value.dialect === 'draft-2020-12'
);

const readSchema = (document: JsonSchema.Document<'draft-2020-12'>) =>
  SchemaRepresentation.fromJsonSchemaDocument(document, { patterns: 'apply' }) as Schema.Codec<unknown, unknown>;

export const Handle = Schema.Struct({ digest: Schema.String, stream: Schema.optionalKey(Schema.Literal(true)) });

export const PluginDescription = Schema.Struct({
  name: Schema.String,
  needs: Schema.Record(
    Schema.String,
    Schema.Struct({ ...Handle.fields, request: Schema.String, optional: Schema.optionalKey(Schema.Literal(true)) })
  ),
  handles: Schema.Record(Schema.String, Handle),
  settings: Schema.optionalKey(SchemaDocument),
  claims: Schema.Array(
    Schema.Struct({ at: Schema.Literals([...keyLocations, 'on']), key: Schema.String, schema: SchemaDocument })
  ),
});

const CallContext = Schema.Struct({
  caller: Schema.String,
  subject: Schema.NullOr(Subject),
  operation: Schema.String,
  handled: Schema.Array(Schema.String),
  repo: Schema.optionalKey(Schema.String),
  tracker: Schema.optionalKey(
    Schema.Struct({
      plugin: Schema.String,
      dir: Schema.optionalKey(Schema.String),
      trust: Schema.optionalKey(Schema.Array(Schema.String)),
    })
  ),
  meta: Schema.optionalKey(Schema.Unknown),
  key: Schema.optionalKey(Schema.Unknown),
  claims: Schema.Record(Schema.String, Schema.Unknown),
});

const pluginEnv = ['AGENTGRAPH_PLUGIN_SECRET', 'AGENTGRAPH_PLUGIN_SOCKETS', 'AGENTGRAPH_PLUGIN_SETTINGS'];
const callHeader = 'x-agentgraph-call';
const contextHeader = 'x-agentgraph-context';

export const ContainerSettings = Schema.Union([
  Schema.Literal(true),
  Schema.Struct({
    image: Schema.optionalKey(Schema.String),
    network_mode: Schema.optionalKey(Schema.String),
    mem_limit: Schema.optionalKey(Schema.String),
    cpus: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
    environment: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/)))),
  }),
]);

type PluginLaunch = {
  module: string;
  serve: string;
  files: string;
  sockets: string;
  container: Exclude<typeof ContainerSettings.Type, true>;
};

const makeWireGroup = (requests: WireRequests) =>
  RpcGroup.make(
    ...Record.collect(requests, (tag, { stream }) => {
      const fields = { payload: Schema.Any, error: Schema.Any };
      return stream
        ? Rpc.make(tag, { ...fields, success: Schema.Any, stream: true })
        : Rpc.make(tag, { ...fields, success: Schema.Struct({ value: Schema.optionalKey(Schema.Any) }) });
    })
  );

const settle = (promise: Promise<unknown>) =>
  promise.then(
    value => Exit.succeed({ value }),
    (error: unknown) => (error instanceof RequestFailure ? Exit.fail(error.failure) : Exit.die(error))
  );

const makeWireHandler = (requests: Record.ReadonlyRecord<string, { stream?: true; run: WireRun }>) => {
  const group = makeWireGroup(requests);
  const handlers = Record.map(
    requests,
    ({ stream, run }) =>
      (payload: unknown, { headers }: { headers: Record<string, string> }) => {
        if (!stream) return Effect.flatten(Effect.promise(signal => settle(run(payload, headers, signal))));
        return Stream.unwrap(
          Effect.gen(function* () {
            const controller = new AbortController();
            yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()));
            const items = yield* Effect.tryPromise({
              try: async () => (await run(payload, headers, controller.signal)) as AsyncIterable<unknown>,
              catch: error => error,
            });
            const iterator = items[Symbol.asyncIterator]();
            const cancel = async () => {
              controller.abort();
              return (await iterator.return?.()) ?? { done: true as const, value: undefined };
            };
            return Stream.fromAsyncIterable(
              { [Symbol.asyncIterator]: () => ({ next: () => iterator.next(), return: cancel }) },
              error => error
            );
          })
        ).pipe(
          Stream.catch(error => (error instanceof RequestFailure ? Stream.fail(error.failure) : Stream.die(error)))
        );
      }
  );
  return HttpRouter.toWebHandler(
    RpcServer.layerHttp({ group, path: '/', protocol: 'http' }).pipe(
      Layer.provide([group.toLayer(handlers as never), RpcSerialization.layerNdjson])
    ),
    { disableLogger: true }
  );
};

const listenSocket = async (path: string, secret: string, handle: (request: Request) => Promise<Response>) => {
  await rm(path, { force: true });
  const bearer = `Bearer ${secret}`;
  const server = createServer(async (incoming, outgoing) => {
    if (incoming.headers.authorization !== bearer) return void outgoing.writeHead(401).end();
    if (incoming.method !== 'POST') return void outgoing.writeHead(405).end();
    const controller = new AbortController();
    outgoing.on('close', () => controller.abort());
    try {
      const response = await handle(
        new Request(`http://plugin${incoming.url ?? '/'}`, {
          method: 'POST',
          headers: incoming.headers as Record<string, string>,
          body: Readable.toWeb(incoming) as ReadableStream,
          duplex: 'half',
          signal: controller.signal,
        } as RequestInit)
      );
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) return void outgoing.end();
      await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), outgoing);
    } catch {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(500).end();
    }
  });
  await once(server.listen(path), 'listening');
  return server.unref();
};

const fetchSocket = (path: string, secret: string) => async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const body = Buffer.from(await request.arrayBuffer());
  return new Promise((resolve, reject) => {
    const sent = sendRequest(
      {
        socketPath: path,
        path: new URL(request.url).pathname,
        method: request.method,
        headers: { ...Object.fromEntries(request.headers), authorization: `Bearer ${secret}` },
        signal: request.signal,
      },
      response =>
        resolve(
          new Response(Readable.toWeb(response) as ReadableStream, {
            status: response.statusCode ?? 500,
            headers: response.headers as Record<string, string>,
          })
        )
    );
    sent.on('error', reject);
    sent.end(body);
  });
};

const openWireClient = async (path: string, secret: string, requests: WireRequests) => {
  const protocol = RpcClient.layerProtocolHttp({ url: 'http://plugin/' }).pipe(
    Layer.provide([
      FetchHttpClient.layer.pipe(
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchSocket(path, secret) as typeof globalThis.fetch))
      ),
      RpcSerialization.layerNdjson,
    ])
  );
  const client = await Effect.runPromise(
    RpcClient.make(makeWireGroup(requests)).pipe(Scope.provide(Scope.makeUnsafe()), Effect.provide(protocol))
  );
  const fail = (tag: string) => (error: unknown) =>
    error instanceof RpcClientError.RpcClientError
      ? new Error(`${tag}: ${error.message}`)
      : new RequestFailure(`${tag} failed`, error);
  return {
    call: (tag: string, payload: unknown, headers: Record<string, string>, signal: AbortSignal, end = () => {}) => {
      const sent = (client as Record<string, (payload: unknown, options: object) => unknown>)[tag]!(payload, {
        headers,
      }) as Effect.Effect<{ value?: unknown }, unknown> | Stream.Stream<unknown, unknown>;
      if (!Stream.isStream(sent))
        return Effect.runPromise(Effect.mapBoth(sent, { onSuccess: a => a.value, onFailure: fail(tag) }), {
          signal,
        }).finally(end);
      const stopped = Effect.callback<void>(resume => {
        if (signal.aborted) return resume(Effect.void);
        signal.addEventListener('abort', () => resume(Effect.void), { once: true });
      });
      return Promise.resolve(
        Stream.toAsyncIterable(
          sent.pipe(Stream.mapError(fail(tag)), Stream.interruptWhen(stopped), Stream.ensuring(Effect.sync(end)))
        )
      );
    },
  };
};

const notNull = { type: ['object', 'array', 'string', 'number', 'boolean'] };

const replaceNotNull = (value: unknown): unknown =>
  isDeepStrictEqual(value, { not: { type: 'null' } })
    ? notNull
    : Array.isArray(value)
      ? value.map(replaceNotNull)
      : isRecord(value)
        ? Record.map(value, replaceNotNull)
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

const readHooks = (plugin: DefinedPlugin) => {
  const hooks: Record<string, { stream?: true; digest: string; hook: RequestHook }> = { ...plugin.handles };
  for (const [tag, { request, hook }] of Record.toEntries(sent)) {
    const run = plugin.on?.[hook];
    if (run)
      hooks[tag] = { digest: readDigest(request), ...(tag === 'events' && { stream: true as const }), hook: run };
  }
  return hooks;
};

const describePlugin = (plugin: DefinedPlugin): typeof PluginDescription.Type => ({
  name: plugin.name,
  needs: plugin.needs,
  handles: Record.map(readHooks(plugin), hook => Struct.pick(hook, ['digest', 'stream'])),
  ...(plugin.settingsSchema && { settings: toDocument(plugin.settingsSchema, `plugin ${plugin.name} settings`) }),
  claims: (plugin.claims ?? []).map(({ at, key, schema }) => ({
    at,
    key,
    schema: toDocument(schema, `plugin ${plugin.name} key ${key} in ${at}`),
  })),
});

const servePlugin = async (specifier: string) => {
  const { AGENTGRAPH_PLUGIN_SECRET: secret, AGENTGRAPH_PLUGIN_SOCKETS: sockets = process.cwd() } = process.env;
  const settings: unknown = JSON.parse(process.env.AGENTGRAPH_PLUGIN_SETTINGS ?? '{}');
  for (const name of pluginEnv) delete process.env[name];
  if (!secret) throw new Error('set AGENTGRAPH_PLUGIN_SECRET; the plugin answers only requests that carry it');
  const plugin = (await import(specifier.includes(':') ? specifier : pathToFileURL(specifier).href))
    .default as DefinedPlugin;
  const description = describePlugin(plugin);
  const decoded = plugin.settingsSchema
    ? Schema.decodeUnknownSync(plugin.settingsSchema as Schema.Codec<unknown, unknown>, {
        onExcessProperty: 'error',
      })(settings)
    : undefined;
  const engine = await openWireClient(
    join(sockets, 'engine.sock'),
    secret,
    Record.fromEntries(Record.values(plugin.needs).map(need => [need.request, need]))
  );
  const listed = new Set(Record.values(plugin.needs).map(need => need.request));
  const openHost = (headers: Readonly<Record<string, string>>, signal: AbortSignal): RequestHost => {
    const context = parseJson(CallContext, headers[contextHeader] ?? '', `plugin ${plugin.name} call`);
    const call = { [callHeader]: headers[callHeader] ?? '' };
    return {
      ...Struct.pick(context, ['caller', 'operation', 'handled', 'key', 'repo', 'tracker']),
      subject: context.subject ?? undefined,
      files: { dir: process.cwd() },
      log: line => console.error(`${plugin.name}: ${line}`),
      signal,
      settings: decoded,
      env: {},
      meta: { read: () => context.meta },
      claim: async (_at, _name, key) => context.claims[key],
      need: (request, payload, schema) =>
        listed.has(request)
          ? runRequest(`${request} from plugin ${plugin.name}`, schema, 'encode', payload, encoded =>
              engine.call(request, encoded, call, signal)
            )
          : Promise.reject(new Error(`plugin ${plugin.name} calls ${request}, which it does not list in needs`)),
    };
  };
  const handler = makeWireHandler(
    Record.map(readHooks(plugin), ({ stream, hook }) => ({
      ...(stream && { stream }),
      run: (payload: unknown, headers: Readonly<Record<string, string>>, signal: AbortSignal) =>
        hook(payload, openHost(headers, signal)),
    }))
  );
  await listenSocket(join(sockets, 'plugin.sock'), secret, request => handler.handler(request));
  process.stdout.write(`${JSON.stringify(description)}\n`);
  process.stdin.on('end', () => process.exit(0)).resume();
};

const serveFile = fileURLToPath(new URL(`./serve${extname(import.meta.filename)}`, import.meta.url));
const plugins = new Map<string, Promise<unknown>>();

export const makeProcessArgs = (launch: PluginLaunch) => [process.execPath, launch.serve, launch.module];

const findModuleDirs = (dir: string): string[] =>
  dirname(dir) === dir ? [] : [join(dir, 'node_modules'), ...findModuleDirs(dirname(dir))];

export const makeDockerArgs = ({ module, serve, files, sockets, container }: PluginLaunch) => {
  const root = dirname(dirname(serve));
  const runtime = [
    dirname(serve),
    join(root, 'package.json'),
    dirname(module),
    ...findModuleDirs(root).filter(existsSync),
  ];
  const mounts = [
    `${files}:${files}`,
    `${sockets}:${sockets}`,
    ...[...new Set(runtime)].map(path => `${path}:${path}:ro`),
  ];
  return [
    'docker',
    ...dockerRunArgs,
    ...`--rm -i --init --read-only --user ${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`.split(' '),
    '--network',
    container.network_mode ?? 'none',
    ...(container.mem_limit ? ['--memory', container.mem_limit] : []),
    ...(container.cpus ? ['--cpus', String(container.cpus)] : []),
    ...mounts.flatMap(mount => ['--volume', mount]),
    '--workdir',
    files,
    ...[...pluginEnv, ...(container.environment ?? [])].flatMap(name => ['--env', name]),
    container.image ?? sandboxImage,
    'node',
    serve,
    module,
  ];
};

type PluginSpec = {
  name: string;
  module: string;
  settings: unknown;
  container: typeof ContainerSettings.Type;
  data: string;
};

const runPlugin = async (spec: PluginSpec, launch: (launch: PluginLaunch) => string[], evict: () => void) => {
  const container = spec.container === true ? {} : spec.container;
  const sockets = join(spec.data, 'sockets', randomUUID().slice(0, 8));
  const files = join(spec.data, 'plugins', spec.name);
  await Promise.all([mkdir(sockets, { recursive: true }), mkdir(files, { recursive: true })]);
  const secret = randomBytes(32).toString('hex');
  const [command, ...args] = launch({ module: spec.module, serve: serveFile, files, sockets, container });
  const child = spawn(command!, args, {
    cwd: files,
    env: {
      PATH: process.env.PATH ?? '',
      ...Record.fromEntries(
        (container.environment ?? []).flatMap(name => (process.env[name] ? [[name, process.env[name]]] : []))
      ),
      AGENTGRAPH_PLUGIN_SECRET: secret,
      AGENTGRAPH_PLUGIN_SOCKETS: sockets,
      AGENTGRAPH_PLUGIN_SETTINGS: JSON.stringify(spec.settings ?? {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let stderr = '';
  const keepTail = (chunk: Buffer) => (stderr = (stderr + chunk).slice(-4096));
  child.stderr.on('data', keepTail).pipe(process.stderr, { end: false });
  const [line] = await Promise.race([
    once(createInterface({ input: child.stdout }), 'line'),
    exited.then(([code]) => {
      throw new Error(/^\w*Error: (.*)$/m.exec(stderr)?.[1] ?? `plugin ${spec.module} exited ${code}`);
    }),
  ]);
  child.stderr.off('data', keepTail);
  child.unref();
  for (const pipe of [child.stdin, child.stdout, child.stderr]) (pipe as unknown as { unref(): void }).unref();
  const { name, needs, handles, settings, claims } = parseJson(PluginDescription, String(line), spec.module);
  if (name !== spec.name) throw new Error(`plugins.${spec.name}: ${spec.module} serves a plugin named ${name}`);
  for (const [tag, { digest }] of Record.toEntries(handles))
    if (Object.hasOwn(sent, tag) && digest !== readDigest(sent[tag as keyof typeof sent].request))
      throw new Error(`plugin ${name} handles ${tag} with another schema than this engine sends`);
  const plugin = await openWireClient(join(sockets, 'plugin.sock'), secret, handles);
  const calls = new Map<string, RequestHost>();
  const needed = makeWireHandler(
    Record.fromEntries(
      Record.values(needs).map(({ request, stream }) => [
        request,
        {
          ...(stream && { stream }),
          run: async (payload: unknown, headers: Readonly<Record<string, string>>, signal: AbortSignal) => {
            const host = calls.get(headers[callHeader] ?? '');
            if (!host) throw new Error(`plugin ${name} calls ${request} outside a call the engine made`);
            return host.need(request, payload, undefined, AbortSignal.any([host.signal, signal]));
          },
        },
      ])
    )
  );
  const server = await listenSocket(join(sockets, 'engine.sock'), secret, request => needed.handler(request));
  const close = () => (evict(), server.close(), rm(sockets, { recursive: true, force: true }));
  void exited.then(close, close);
  const keys = claims.flatMap(claim => (claim.at === 'settings' && claim.key !== name ? [claim.key] : []));
  const send =
    (tag: string): RequestHook =>
    async (payload, host) => {
      const call = randomUUID();
      calls.set(call, host);
      const context: typeof CallContext.Encoded = {
        ...Struct.pick(host, ['caller', 'operation', 'handled', 'repo', 'tracker']),
        subject: host.subject ?? null,
        meta: host.meta?.read(),
        key: host.key,
        claims: Record.fromEntries(
          await Promise.all(keys.map(async key => [key, await host.claim?.('settings', '', key)] as const))
        ),
      };
      return plugin.call(
        tag,
        payload,
        { [callHeader]: call, [contextHeader]: JSON.stringify(context) },
        host.signal,
        () => calls.delete(call)
      );
    };
  const on = Record.fromEntries(
    Record.collect(sent, (tag, { hook }) => (Object.hasOwn(handles, tag) ? [[hook, send(tag)] as const] : [])).flat()
  );
  return {
    name,
    ...(settings && { settingsSchema: readSchema(settings) }),
    ...(claims.length > 0 && { claims: claims.map(claim => ({ ...claim, schema: readSchema(claim.schema) })) }),
    ...(!Record.isEmptyRecord(on) && { on }),
    ...(on.events && { watch: makeWatch(on.events) }),
    needs,
    handles: Record.fromEntries(
      Record.collect(handles, (tag, handle) =>
        Object.hasOwn(sent, tag) ? [] : [[tag, { ...handle, hook: send(tag) }] as const]
      ).flat()
    ),
  };
};

export const startPlugin = (spec: PluginSpec, launch: (launch: PluginLaunch) => string[]) => {
  const key = JSON.stringify([spec, launch.name]);
  const known = plugins.get(key);
  if (known) return known;
  const evict = () => {
    if (plugins.get(key) === started) plugins.delete(key);
  };
  const started = runPlugin(spec, launch, evict);
  plugins.set(key, started);
  started.catch(evict);
  return started;
};

if (process.argv[1] === serveFile) void servePlugin(process.argv[2] ?? '');
