import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, rmSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { createServer, request as sendRequest } from 'node:http';
import { registerHooks } from 'node:module';
import { dirname, extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  Effect,
  Exit,
  type JsonSchema,
  Layer,
  Record,
  Redacted,
  Schema,
  Scope,
  SchemaRepresentation,
  Stream,
  Struct,
} from 'effect';
import { FetchHttpClient, HttpRouter } from 'effect/http';
import { Rpc, RpcClient, RpcClientError, RpcGroup, RpcSerialization, RpcServer } from 'effect/rpc';
import type { RequestHook, RequestHost } from './define.ts';
import { Subject, TriggerData } from './event.ts';
import { keyLocations } from './keys.ts';
import { isRecord } from './meta.ts';
import { parseJson } from './read.ts';
import { ReadPage } from './page.ts';
import { readDigest, RequestFailure, sent } from './requests.ts';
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

type WireRun = (payload: unknown, headers: Readonly<Record<string, string>>, signal: AbortSignal) => Promise<unknown>;
type WireRequests = Record.ReadonlyRecord<string, { stream?: true }>;

export const SchemaDocument = Schema.declare(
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
  env: Schema.optionalKey(Schema.Array(Schema.String)),
  page: Schema.optionalKey(
    Schema.Struct({ title: Schema.String, watch: Schema.optionalKey(Schema.Array(Schema.String)) })
  ),
  claims: Schema.Array(
    Schema.Struct({ at: Schema.Literals([...keyLocations, 'on']), key: Schema.String, schema: SchemaDocument })
  ),
  triggers: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Struct({ schema: SchemaDocument, ...TriggerData.fields }))
  ),
});

export const CallContext = Schema.Struct({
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
      as: Schema.optionalKey(Schema.String),
      studio: Schema.optionalKey(Schema.String),
    })
  ),
  meta: Schema.optionalKey(Schema.Unknown),
  settings: Schema.optionalKey(Schema.Unknown),
  env: Schema.Record(Schema.String, Schema.String),
  key: Schema.optionalKey(Schema.Unknown),
  claims: Schema.Record(Schema.String, Schema.Unknown),
});

export const pluginEnv = ['AGENTGRAPH_PLUGIN_SECRET', 'AGENTGRAPH_PLUGIN_SOCKETS'];
export const callHeader = 'x-agentgraph-call';
export const contextHeader = 'x-agentgraph-context';

const ContainerSettings = Schema.Union([
  Schema.Literal(true),
  Schema.Struct({
    image: Schema.optionalKey(Schema.String),
    network_mode: Schema.optionalKey(Schema.String),
    mem_limit: Schema.optionalKey(Schema.String),
    cpus: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
    environment: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/)))),
    volumes: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
]);

export const Placement = Schema.Struct({
  container: Schema.optionalKey(ContainerSettings),
  group: Schema.optionalKey(Schema.String),
});

type GroupLaunch = {
  modules: string[];
  serve: string;
  files: string[];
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

export const makeWireHandler = (requests: Record.ReadonlyRecord<string, { stream?: true; run: WireRun }>) => {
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

export const startSocket = async (path: string, secret: string, handle: (request: Request) => Promise<Response>) => {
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
      outgoing.destroy();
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
    sent.on('error', reject).end(body);
  });
};

const makeWireError = (tag: string) => (error: unknown) =>
  error instanceof RpcClientError.RpcClientError
    ? new Error(`${tag}: ${error.message}`)
    : new RequestFailure(`${tag} failed`, error);

export const makeWireClient = async (path: string, secret: string, requests: WireRequests) => {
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
  return {
    call: (tag: string, payload: unknown, headers: Record<string, string>, signal: AbortSignal, end = () => {}) => {
      const sent = (client as Record<string, (payload: unknown, options: object) => unknown>)[tag]!(payload, {
        headers,
      }) as Effect.Effect<{ value?: unknown }, unknown> | Stream.Stream<unknown, unknown>;
      if (!Stream.isStream(sent))
        return Effect.runPromise(Effect.mapBoth(sent, { onSuccess: a => a.value, onFailure: makeWireError(tag) }), {
          signal,
        }).finally(end);
      const stopped = signal.aborted ? Effect.void : Effect.promise(stop => once(signal, 'abort', { signal: stop }));
      return Promise.resolve(
        Stream.toAsyncIterable(
          sent.pipe(
            Stream.mapError(makeWireError(tag)),
            Stream.interruptWhen(stopped),
            Stream.ensuring(Effect.sync(end))
          )
        )
      );
    },
  };
};

const serveFile = fileURLToPath(new URL('./plugins/host' + extname(import.meta.filename), import.meta.url));
const groups = new Map<string, Promise<ReturnType<typeof makeServedPlugin>[]>>();
const running = new Map<string, () => Promise<void>>();
process.on('beforeExit', () => void Promise.all([...running.values()].map(close => close())));
process.on('exit', () => running.forEach((_, sockets) => rmSync(sockets, { recursive: true, force: true })));

const readWorkdir = (files: string[]) => (files.length === 1 ? files[0]! : dirname(files[0]!));

export const makeProcessArgs = (launch: GroupLaunch) => [process.execPath, launch.serve, ...launch.modules];

export const makeDockerArgs = ({ modules, serve, files, sockets, container }: GroupLaunch) => {
  const runtime = dirname(dirname(serve));
  const root = dirname(runtime);
  const nodeModules = [join(root, 'node_modules'), ...(/^.*\/node_modules(?=\/)/.exec(root) ?? [])].filter(existsSync);
  const readable = new Set([runtime, join(root, 'package.json'), ...modules.map(m => dirname(m)), ...nodeModules]);
  return [
    'docker',
    ...dockerRunArgs,
    ...`--rm -i --init --read-only --user ${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`.split(' '),
    '--network',
    container.network_mode ?? 'none',
    ...(container.mem_limit ? ['--memory', container.mem_limit] : []),
    ...(container.cpus ? ['--cpus', String(container.cpus)] : []),
    ...[...files, sockets].flatMap(path => ['--volume', `${path}:${path}`]),
    ...(container.volumes ?? []).flatMap(volume => ['--volume', volume]),
    ...[...readable].flatMap(path => ['--volume', `${path}:${path}:ro`]),
    '--workdir',
    readWorkdir(files),
    ...[...pluginEnv, ...(container.environment ?? [])].flatMap(name => ['--env', name]),
    container.image ?? sandboxImage,
    'node',
    serve,
    ...modules,
  ];
};

type Launch = (launch: GroupLaunch) => string[];
type Described = readonly (typeof PluginDescription.Type)[];

type GroupSpec = {
  name: string;
  plugins: { name: string; module: string; described?: Described[number] }[];
  container: typeof ContainerSettings.Type | undefined;
  data: string;
  startMs?: number;
  stopMs: number;
};

const openGroup = async (spec: GroupSpec, launch: Launch, evict: () => void, known?: Described) => {
  const container = spec.container === true ? {} : (spec.container ?? {});
  const sockets = join(spec.data, 'sockets', randomUUID().slice(0, 8));
  const files = spec.plugins.map(plugin => join(spec.data, 'plugins', plugin.name));
  await Promise.all([sockets, ...files].map(path => mkdir(path, { recursive: true })));
  const secret = randomBytes(32).toString('hex');
  const modules = spec.plugins.map(plugin => plugin.module);
  const [command, ...args] = launch({ modules, serve: serveFile, files, sockets, container });
  const child = spawn(command!, args, {
    cwd: readWorkdir(files),
    env: {
      PATH: process.env.PATH ?? '',
      ...Record.fromEntries(
        (container.environment ?? []).flatMap(name => (process.env[name] ? [[name, process.env[name]]] : []))
      ),
      AGENTGRAPH_PLUGIN_SECRET: secret,
      AGENTGRAPH_PLUGIN_SOCKETS: sockets,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.write(`${JSON.stringify(files)}\n`);
  const exited = once(child, 'close').catch((error: Error) => [error.message]);
  let tail = '';
  createInterface({ input: child.stderr }).on('line', line => {
    tail = `${tail}${line}\n`.slice(-4096);
    console.error(`[${spec.name}] ${line}`);
  });
  const close = async () => {
    running.delete(sockets);
    evict();
    child.ref();
    child.stdin.end();
    setTimeout(() => child.kill('SIGKILL'), spec.stopMs).unref();
    await exited;
    await rm(sockets, { recursive: true, force: true });
  };
  running.set(sockets, close);
  const wait = spec.container === undefined ? (spec.startMs ?? 30_000) : undefined;
  const fail = (why: string) => new Error(`plugin group ${spec.name} ${why}: ${tail.trimEnd()}`);
  const late = Promise.withResolvers<never>();
  const kill = () => (child.kill('SIGKILL'), late.reject(fail(`did not start within ${wait! / 1000} s`)));
  const bound = wait && setTimeout(kill, wait);
  const ready = once(createInterface({ input: child.stdout }), 'line');
  void exited.then(([code]) => late.reject(fail(`exited ${code}`)));
  try {
    const [line] = await Promise.race([ready, late.promise]).finally(() => clearTimeout(bound));
    const descriptions = parseJson(Schema.Array(PluginDescription), String(line), `plugin group ${spec.name}`);
    const misnamed = spec.plugins.find(({ name }, i) => descriptions[i]?.name !== name);
    if (misnamed) throw new Error(`${misnamed.module} serves no plugin named ${misnamed.name}`);
    if ((known ?? spec.plugins.map(p => p.described)).some((d, i) => d && !isDeepStrictEqual(descriptions[i], d)))
      throw new Error(`plugin group ${spec.name} describes other plugins than the engine loaded`);
    for (const { name, handles } of descriptions)
      for (const [tag, { digest }] of Record.toEntries(handles))
        if (Object.hasOwn(sent, tag) && digest !== readDigest(sent[tag as keyof typeof sent].request))
          throw new Error(`plugin ${name} handles ${tag} with another schema than this engine sends`);
    const handles = descriptions.flatMap(({ name, handles }) =>
      Record.collect(handles, (tag, handle) => [`${name}/${tag}`, handle] as const)
    );
    const plugin = await makeWireClient(join(sockets, 'plugin.sock'), secret, Record.fromEntries(handles));
    const calls = new Map<string, RequestHost>();
    const needs = descriptions.flatMap(({ name, needs }) =>
      Record.values(needs).map(({ request, stream }) => {
        const run = async (payload: unknown, headers: Readonly<Record<string, string>>, signal: AbortSignal) => {
          const host = calls.get(headers[callHeader] ?? '');
          if (!host) throw new Error(`plugin ${name} calls ${request} outside a call the engine made`);
          return host.need(request, payload, undefined, AbortSignal.any([host.signal, signal]));
        };
        return [request, { ...(stream && { stream }), run }] as const;
      })
    );
    const needed = makeWireHandler(Record.fromEntries(needs));
    const server = await startSocket(join(sockets, 'engine.sock'), secret, request => needed.handler(request));
    for (const handle of [child, child.stdin, child.stdout, child.stderr]) (handle as { unref(): void }).unref();
    void exited.then(() => (server.close(), close()));
    return { descriptions, calls, call: plugin.call };
  } catch (error) {
    if (child.killed) for (const pipe of child.stdio) pipe?.destroy();
    await (child.killed ? Promise.race([close(), rm(sockets, { recursive: true, force: true })]) : close());
    throw error;
  }
};

type ServedGroup = Awaited<ReturnType<typeof openGroup>>;

const makeServedPlugin = (description: typeof PluginDescription.Type, connect: () => Promise<ServedGroup>) => {
  const { name, handles, settings, claims, page, triggers } = description;
  const keys = claims.flatMap(claim => (claim.at === 'settings' && claim.key !== name ? [claim.key] : []));
  const send =
    (tag: string): RequestHook =>
    async (payload, host) => {
      const group = await connect();
      const call = randomUUID();
      group.calls.set(call, host);
      const context: typeof CallContext.Encoded = {
        ...Struct.pick(host, ['caller', 'operation', 'handled', 'repo', 'tracker', 'settings']),
        subject: host.subject ?? null,
        env: Record.map(host.env, Redacted.value),
        meta: host.meta?.read(),
        key: host.key,
        claims: Record.fromEntries(
          await Promise.all(keys.map(async key => [key, await host.claim?.('settings', '', key)] as const))
        ),
      };
      const headers = { [callHeader]: call, [contextHeader]: JSON.stringify(context) };
      return group.call(`${name}/${tag}`, payload, headers, host.signal, () => group.calls.delete(call));
    };
  const on = Record.fromEntries(
    Record.collect(sent, (tag, { hook }) => (Object.hasOwn(handles, tag) ? [[hook, send(tag)] as const] : [])).flat()
  );
  return {
    ...Struct.pick(description, ['name', 'needs', 'env']),
    ...(settings && { settingsSchema: readSchema(settings) }),
    ...(claims.length > 0 && { claims: claims.map(claim => ({ ...claim, schema: readSchema(claim.schema) })) }),
    ...(!Record.isEmptyRecord(on) && { on }),
    ...(triggers && {
      triggers: Record.map(triggers, ({ schema, ...data }) => ({ settingsSchema: readSchema(schema), ...data })),
    }),
    ...(page && {
      page: { ...page, schema: Schema.Unknown, read: (host: RequestHost) => send(ReadPage._tag)(undefined, host) },
    }),
    handles: Record.map(
      Record.filter(handles, (_, tag) => !Object.hasOwn(sent, tag)),
      (handle, tag) => ({ ...handle, hook: send(tag) })
    ),
  };
};

export const startGroup = (spec: GroupSpec, launch: Launch) => {
  const key = JSON.stringify([spec, launch.name]);
  const known = groups.get(key);
  if (known) return known;
  let open: Promise<ServedGroup> | undefined;
  let first = spec.plugins.every(p => p.described) ? (spec.plugins.map(p => p.described) as Described) : undefined;
  const connect = () => {
    if (open) return open;
    const opening = openGroup(spec, launch, () => void (open === opening && (open = undefined)), first);
    opening.catch(() => groups.get(key) === started && groups.delete(key));
    return (open = opening);
  };
  const serve = (descriptions: Described) => descriptions.map(d => makeServedPlugin(d, connect));
  const started = first ? Promise.resolve(serve(first)) : connect().then(group => serve((first = group.descriptions)));
  groups.set(key, started);
  return started;
};
