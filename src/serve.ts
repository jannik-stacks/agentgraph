import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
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
  Record as Dict,
  Schema,
  Scope,
  SchemaRepresentation,
  Stream,
  Struct,
} from 'effect';
import { FetchHttpClient, HttpRouter } from 'effect/http';
import { Rpc, RpcClient, RpcClientError, RpcGroup, RpcSerialization, RpcServer } from 'effect/rpc';
import type { RequestHook, RequestHost } from './define.ts';
import { Subject } from './event.ts';
import { type KeyLocation, keyLocations } from './keys.ts';
import { isRecord } from './meta.ts';
import { parseJson } from './read.ts';
import { Handle, readDigest, Refused, RequestFailure, sent, TrackerBinding } from './requests.ts';
import { dockerRunArgs, sandboxImage } from './exec.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    const local = {
      '@jannik-stacks/agi/plugins': 'plugin',
      '@jannik-stacks/agi/trackers': 'trackers',
      '@jannik-stacks/agi/runners': 'runners',
    }[specifier];
    if (local)
      return { url: new URL(`./${local}${extname(import.meta.filename)}`, import.meta.url).href, shortCircuit: true };
    if (['effect', 'jose'].some(name => specifier === name || specifier.startsWith(`${name}/`))) {
      if (context.conditions.includes('require')) return { url: import.meta.resolve(specifier), shortCircuit: true };
      return nextResolve(specifier, { ...context, parentURL: import.meta.url });
    }
    return nextResolve(specifier, context);
  },
});

type WireRun = (payload: unknown, headers: Readonly<Record<string, string>>, signal: AbortSignal) => Promise<unknown>;
type WireRequests = Dict.ReadonlyRecord<string, { stream?: true }>;

export const SchemaDocument = Schema.declare(
  (value): value is JsonSchema.Document<'draft-2020-12'> => isRecord(value) && value.dialect === 'draft-2020-12'
);

const readSchema = (document: JsonSchema.Document<'draft-2020-12'>) =>
  SchemaRepresentation.fromJsonSchemaDocument(document, { patterns: 'apply' }) as Schema.Codec<unknown, unknown>;

export const PluginDescription = Schema.Struct({
  name: Schema.String,
  handles: Schema.Record(Schema.String, Handle),
  settings: Schema.optionalKey(SchemaDocument),
  claims: Schema.Array(
    Schema.Struct({ at: Schema.Literals([...keyLocations, 'on']), key: Schema.String, schema: SchemaDocument })
  ),
});

export const CallContext = Schema.Struct({
  caller: Schema.String,
  subject: Schema.NullOr(Subject),
  operation: Schema.String,
  repo: Schema.optionalKey(Schema.String),
  tracker: Schema.optionalKey(TrackerBinding),
  key: Schema.optionalKey(Schema.Unknown),
});

export const pluginEnv = ['AGENTGRAPH_PLUGIN_SECRET', 'AGENTGRAPH_PLUGIN_SOCKETS'];
export const callHeader = 'x-agentgraph-call';
export const contextHeader = 'x-agentgraph-context';

export const ContainerSettings = Schema.Union([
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

type GroupLaunch = {
  modules: string[];
  serve: string;
  files: string[];
  sockets: string;
  container: Exclude<typeof ContainerSettings.Type, true>;
};

const makeWireGroup = (requests: WireRequests) =>
  RpcGroup.make(
    ...Dict.collect(requests, (tag, { stream }) => {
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

export const makeWireHandler = (requests: Dict.ReadonlyRecord<string, { stream?: true; run: WireRun }>) => {
  const group = makeWireGroup(requests);
  const handlers = Dict.map(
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
  const scope = Scope.makeUnsafe();
  const client = await Effect.runPromise(
    RpcClient.make(makeWireGroup(requests)).pipe(
      Scope.provide(scope),
      Effect.provide(protocol),
      Effect.onError(() => Scope.close(scope, Exit.void))
    )
  );
  return {
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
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

type GroupSpec = {
  name: string;
  plugins: { name: string; module: string; settings: unknown }[];
  container: typeof ContainerSettings.Type | undefined;
  data: string;
  stopMs: number;
};

export const callRoutes = {
  call: {},
  'call.stream': { stream: true },
  claim: {},
  'file.read': {},
  'file.received': {},
} as const;

const openGroup = async (
  spec: GroupSpec,
  launch: (launch: GroupLaunch) => string[],
  openHost: (plugin: string) => RequestHost,
  signal: AbortSignal,
  known?: readonly (typeof PluginDescription.Type)[]
) => {
  const container = spec.container === true ? {} : (spec.container ?? {});
  const files = spec.plugins.map(plugin => join(spec.data, 'plugins', plugin.name));
  const root = join(spec.data, 'sockets');
  await Promise.all([root, ...files].map(path => mkdir(path, { recursive: true })));
  const sockets = await mkdtemp(`${root}/`);
  const resources = new AsyncDisposableStack();
  resources.defer(() => rm(sockets, { recursive: true, force: true }));
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= resources.disposeAsync().finally(() => running.delete(sockets)));
  running.set(sockets, close);
  try {
    signal.throwIfAborted();
    const secret = randomBytes(32).toString('hex');
    const modules = spec.plugins.map(plugin => plugin.module);
    const [command, ...args] = launch({ modules, serve: serveFile, files, sockets, container });
    const child = spawn(command!, args, {
      cwd: readWorkdir(files),
      env: {
        PATH: process.env.PATH ?? '',
        ...Dict.fromEntries(
          (container.environment ?? []).flatMap(name => (process.env[name] ? [[name, process.env[name]]] : []))
        ),
        AGENTGRAPH_PLUGIN_SECRET: secret,
        AGENTGRAPH_PLUGIN_SOCKETS: sockets,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = once(child, 'close').catch((error: Error) => [error.message]);
    resources.defer(async () => {
      child.ref();
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), spec.stopMs).unref();
      await exited;
      clearTimeout(timer);
    });
    child.stdin.write(
      `${JSON.stringify(spec.plugins.map((plugin, i) => ({ files: files[i], settings: plugin.settings ?? {} })))}\n`
    );
    let tail = '';
    createInterface({ input: child.stderr }).on('line', line => {
      tail = `${tail}${line}\n`.slice(-4096);
      console.error(`[${spec.name}] ${line}`);
    });
    const [line] = await Promise.race([
      once(createInterface({ input: child.stdout }), 'line', { signal }),
      exited.then(([code]) => {
        throw new Error(`plugin group ${spec.name} exited ${code}: ${tail.trimEnd()}`);
      }),
    ]);
    const descriptions = parseJson(Schema.Array(PluginDescription), String(line), `plugin group ${spec.name}`);
    const misnamed = spec.plugins.find(({ name }, i) => descriptions[i]?.name !== name);
    if (misnamed) throw new Error(`${misnamed.module} serves no plugin named ${misnamed.name}`);
    if (known && !isDeepStrictEqual(descriptions, known))
      throw new Error(`plugin group ${spec.name} describes other plugins since it started again`);
    for (const { name, handles } of descriptions)
      for (const [tag, { digest }] of Dict.toEntries(handles))
        if (Object.hasOwn(sent, tag) && digest !== readDigest(sent[tag as keyof typeof sent].request))
          throw new Error(`plugin ${name} handles ${tag} with another schema than this engine sends`);
    const handles = descriptions.flatMap(({ name, handles }) =>
      Dict.collect(handles, (tag, handle) => [`${name}/${tag}`, handle] as const)
    );
    const plugin = await makeWireClient(join(sockets, 'plugin.sock'), secret, Dict.fromEntries(handles));
    resources.defer(plugin.close);
    const calls = new Map<string, RequestHost>();
    const transfers = new Map<string, Map<string, { received: () => Promise<void>; discard: () => void }>>();
    const run = async (payload: unknown, headers: Readonly<Record<string, string>>, signal: AbortSignal) => {
      const { plugin, tag, digest, input } = payload as Record<'plugin' | 'tag' | 'digest', string> & {
        input: unknown;
      };
      const host = calls.get(headers[callHeader] ?? '') ?? openHost(plugin);
      return host.send!(tag, digest, input, AbortSignal.any([host.signal, signal])).catch((error: unknown) => {
        throw error instanceof Refused ? new RequestFailure(error.reason, Schema.encodeSync(Refused)(error)) : error;
      });
    };
    const claim = async (payload: unknown, headers: Readonly<Record<string, string>>) => {
      const { at, name, key, step } = payload as Record<'name' | 'key', string> & { at: KeyLocation; step?: string };
      return calls.get(headers[callHeader] ?? '')?.claim?.(at, name, key, step);
    };
    const read = async (payload: unknown, headers: Readonly<Record<string, string>>) => {
      const call = headers[callHeader] ?? '';
      const host = calls.get(call);
      const prepare = (
        host?.readFile as
          | (NonNullable<RequestHost['readFile']> & {
              prepare?: (
                ref: string
              ) => Promise<{ bytes: Uint8Array; type: string; received: () => Promise<void>; discard: () => void }>;
            })
          | undefined
      )?.prepare;
      if (!prepare || typeof payload !== 'string') throw new Error('file read is unavailable');
      const file = await prepare(payload);
      if (!calls.has(call)) {
        file.discard();
        throw new Error('file call ended');
      }
      const held = transfers.get(call) ?? new Map();
      transfers.set(call, held);
      held.set(payload, file);
      return { type: file.type, base64: Buffer.from(file.bytes).toString('base64') };
    };
    const received = async (payload: unknown, headers: Readonly<Record<string, string>>) => {
      const held = transfers.get(headers[callHeader] ?? '');
      const file = typeof payload === 'string' ? held?.get(payload) : undefined;
      if (!file) throw new Error('unknown file transfer');
      await file.received();
      held!.delete(payload as string);
    };
    const called = makeWireHandler({
      call: { run },
      'call.stream': { stream: true, run },
      claim: { run: claim },
      'file.read': { run: read },
      'file.received': { run: received },
    });
    resources.defer(() => called.dispose());
    const server = await startSocket(join(sockets, 'engine.sock'), secret, request => called.handler(request));
    resources.defer(() => {
      server.closeAllConnections();
      return server[Symbol.asyncDispose]();
    });
    for (const handle of [child, child.stdin, child.stdout, child.stderr]) (handle as { unref(): void }).unref();
    const crashed = exited.then(async () => {
      const unexpected = !closing && !signal.aborted;
      await close();
      return unexpected;
    });
    return { descriptions, calls, transfers, call: plugin.call, crashed, close };
  } catch (error) {
    await close();
    throw error;
  }
};

type ServedGroup = Awaited<ReturnType<typeof openGroup>>;

const makeServedPlugin = (
  { name, handles, settings, claims }: typeof PluginDescription.Type,
  connect: () => Promise<ServedGroup>
) => {
  let last: { instances: unknown[] } | undefined;
  const send =
    (tag: string): RequestHook =>
    async (payload, host) => {
      const group = await connect();
      if (tag === 'instances.changed' && (last = payload as { instances: unknown[] }).instances.length)
        void group.crashed.then(
          again => again && last === payload && send(tag)(payload, host).catch((e: Error) => host.log(e.message))
        );
      const call = randomUUID();
      group.calls.set(call, host);
      const context: typeof CallContext.Encoded = {
        ...Struct.pick(host, ['caller', 'operation', 'repo', 'tracker']),
        subject: host.subject ?? null,
        key: host.key,
      };
      const headers = { [callHeader]: call, [contextHeader]: JSON.stringify(context) };
      return group.call(`${name}/${tag}`, payload, headers, host.signal, () => {
        group.calls.delete(call);
        for (const file of group.transfers.get(call)?.values() ?? []) file.discard();
        group.transfers.delete(call);
      });
    };
  const on = Dict.fromEntries(
    Dict.collect(sent, (tag, { hook }) => (Object.hasOwn(handles, tag) ? [[hook, send(tag)] as const] : [])).flat()
  );
  return {
    name,
    ...(settings && { settingsSchema: readSchema(settings) }),
    ...(claims.length > 0 && { claims: claims.map(claim => ({ ...claim, schema: readSchema(claim.schema) })) }),
    ...(!Dict.isEmptyRecord(on) && { on }),
    handles: Dict.fromEntries(
      Dict.collect(handles, (tag, handle) =>
        Object.hasOwn(sent, tag) ? [] : [[tag, { ...handle, hook: send(tag) }] as const]
      ).flat()
    ),
  };
};

export const makeGroups = (opening?: AbortSignal) => {
  const groups = new Map<GroupSpec, Promise<ReturnType<typeof makeServedPlugin>[]>>();
  const resources = new AsyncDisposableStack();
  const controller = new AbortController();
  let closing: Promise<void> | undefined;
  const startGroup = (
    spec: GroupSpec,
    launch: (launch: GroupLaunch) => string[],
    openHost: (plugin: string) => RequestHost
  ) => {
    controller.signal.throwIfAborted();
    const known = groups.get(spec);
    if (known) return known;
    let open: Promise<ServedGroup> | undefined;
    let first: ServedGroup['descriptions'] | undefined;
    const connect = async () => {
      controller.signal.throwIfAborted();
      if (open) return open;
      const signal = !first && opening ? AbortSignal.any([controller.signal, opening]) : controller.signal;
      const evict = () => {
        open = undefined;
      };
      open = openGroup(spec, launch, openHost, signal, first);
      void open.then(group => group.crashed.then(evict, evict), evict);
      return open;
    };
    resources.defer(() =>
      open?.then(
        group => group.close(),
        () => {}
      )
    );
    const started = connect().then(group => (first = group.descriptions).map(d => makeServedPlugin(d, connect)));
    groups.set(spec, started);
    return started;
  };
  return {
    startGroup,
    close: () => {
      controller.abort();
      return (closing ??= resources.disposeAsync());
    },
  };
};
