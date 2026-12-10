import { isOnSubject } from './record.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Effect, Layer, Scope } from 'effect';
import { Predicate, Record as Dict, Result, Schema, SchemaRepresentation, Struct } from 'effect';
import type { SandboxRunner } from './runner.ts';
import type { Rpc } from 'effect/rpc';
import type { KeyClaim, KeyLocation } from './keys.ts';
import type { PageHost } from './page.ts';
import type { Subjects } from './subjects.ts';
import type { PolicyMatch, PolicyWatch } from './result.ts';
import { type JsonValue, ownerPattern } from './meta.ts';
import { keyLocations, wrapping } from './keys.ts';
import {
  CallTool,
  engine,
  Handle,
  type RequestContext,
  type RequestHost,
  type RequestHook,
  type Answer,
  readDigest,
  readRequest,
  runRequest,
  type PluginRequest,
  Refused,
  type Requests,
  type RunView,
  sent,
} from './requests.ts';

export type PluginFiles = RequestHost['files'];

export type PluginContext<S = undefined> = Readonly<Pick<RequestHost, 'env' | 'files' | 'log'>> & {
  readonly settings: S;
};

type Written = { why: string } | Record<'ref' | 'base' | 'stat', string>;
export type CliHost = {
  instance: { data: string; dir: string; checkout: string; owner: string };
  layer: (trust?: readonly string[]) => Layer.Layer<Subjects>;
  sync: () => Promise<void>;
  prepare: (nothing: string) => Promise<unknown>;
  drive: (issue: number, labels?: Record<string, string>) => Promise<void>;
  report: (issue: number, merged?: boolean, written?: Written) => Promise<void>;
  fail: (message: string, code?: number) => never;
};
type CliRun = (input: { args: string[]; flags: Record<string, string[] | undefined> }, host: CliHost) => Promise<void>;

export type RunnerHost = { data: string; image?: string; cache?: string; direct?: string[] };

type RunnerFactory<S = unknown> = (
  host: PluginContext<S> & RunnerHost
) => Effect.Effect<SandboxRunner, unknown, Scope.Scope>;

const Fn = <F>() => Schema.declare((value): value is F => typeof value === 'function');
const Codec = Schema.declare((value): value is Schema.Codec<unknown, unknown> => Schema.isSchema(value));

const onHook = Schema.optionalKey(Fn<RequestHook>());

export const PluginFile = Schema.Struct({
  name: Schema.String.check(
    Schema.isPattern(ownerPattern),
    Schema.makeFilter(name => (name !== 'engine' && name !== 'run') || `${name} is reserved`)
  ),
  settingsSchema: Schema.optional(Codec),
  claims: Schema.optional(
    Schema.Array(Schema.Struct({ at: Schema.Literals([...keyLocations, 'on']), key: Schema.String, schema: Codec }))
  ),
  on: Schema.optional(Schema.Struct({ status: onHook, session: onHook, instances: onHook, drafts: onHook })),
  page: Schema.optional(
    Schema.Struct({
      title: Schema.String,
      schema: Codec,
      read: Fn<(context: PluginContext<unknown> & PageHost) => Promise<unknown>>(),
      watch: Schema.optionalKey(Schema.Array(Schema.String)),
    })
  ),
  env: Schema.optional(Schema.Array(Schema.String)),
  runner: Schema.optional(Fn<RunnerFactory>()),
  cli: Schema.optional(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^[a-z][a-z-]*$/)),
      Schema.Struct({
        args: Schema.optionalKey(Schema.String),
        flags: Schema.optionalKey(Schema.Array(Schema.String)),
        what: Schema.String,
        run: Fn<CliRun>(),
      })
    )
  ),
  handles: Schema.optional(Schema.Record(Schema.String, Schema.Struct({ ...Handle.fields, hook: Fn<RequestHook>() }))),
});
export type CliVerb = NonNullable<typeof PluginFile.Type.cli>[string];

type PluginKey = Schema.Top | { at: readonly (KeyLocation | 'on')[]; schema: Schema.Codec<unknown, unknown> };
type PluginSettings<K, N extends string> =
  K extends Record<N, infer S extends Schema.Top> ? Schema.Schema.Type<S> : undefined;
type RequestHooks<K, T> = {
  [R in keyof T]?: (
    payload: Rpc.Payload<T[R]>,
    context: RequestContext<
      R extends 'instances.changed' ? { [P in keyof K as K[P] extends Schema.Top ? P : never]: K[P] } : K
    > &
      Pick<RequestHost, 'env' | 'files' | 'write'>
  ) => Answer<T[R]>;
};

type PluginTool<I, C> = {
  description: string;
  input: Schema.Codec<I, unknown>;
  run: (
    input: I,
    context: C & { run: typeof RunView.Type; session: string } & Pick<
        RequestHost,
        'env' | 'files' | 'repo' | 'readFile'
      >
  ) => Promise<unknown>;
};

export const requestSignal = new AsyncLocalStorage<AbortSignal>();

const runHook = (request: PluginRequest, run: RequestHook, hook: unknown): RequestHook => {
  const stream = readRequest(request).stream;
  if (stream !== (Object.prototype.toString.call(hook) === '[object AsyncGeneratorFunction]'))
    throw new Error(
      `${request._tag} ${stream ? 'streams; hook it with an async function*' : 'answers once; hook it without a generator'}`
    );
  return (input, host) =>
    runRequest(request._tag, request, 'decode', input, async payload =>
      requestSignal.run(host.signal, run, payload, host)
    );
};

type Node = Record<string, unknown>;
const map = (node: unknown, f: (node: Node) => unknown): unknown =>
  Array.isArray(node)
    ? node.map(n => map(n, f))
    : node && Object.getPrototypeOf(node) === Object.prototype
      ? f(Object.fromEntries(Object.entries(node).map(([k, v]) => [k, map(v, f)])))
      : node;

const { checks: finite } = SchemaRepresentation.toRepresentation(Schema.Finite.ast).representation as Extract<
  SchemaRepresentation.Representation,
  { _tag: 'Number' }
>;

const narrow = (node: Node) => {
  if (node._tag === 'Number') return { ...node, checks: [...(node.checks as Node[]), ...finite] };
  if (node._tag !== 'Union') return node;
  const types = (node.types as Node[]).filter(t => t._tag !== 'Undefined');
  return types.length === 1 && !(node.checks as unknown[]).length && !node.annotations ? types[0] : { ...node, types };
};

export const makeJsonSchema = (schema: Schema.Top) => {
  const representation = map(SchemaRepresentation.toRepresentation(schema.ast), narrow);
  const { schema: root, definitions } = SchemaRepresentation.toJsonSchemaDocument(
    representation as SchemaRepresentation.Document,
    { onExcessProperty: 'error' }
  );
  return Object.keys(definitions).length ? { ...root, $defs: definitions } : root;
};

const describeRequest = (request: PluginRequest) => ({
  digest: readDigest(request),
  ...(readRequest(request).stream && { stream: true as const }),
});

export const makeWatchAction = <R extends PluginRequest>(
  request: R,
  input: Rpc.Payload<R> extends { input: infer I; match: typeof PolicyMatch.Type } ? I & typeof JsonValue.Type : never,
  debounce?: Extract<typeof PolicyWatch.Type.action, { request: string }>['debounce']
) => ({
  kind: 'request' as const,
  request: request._tag,
  digest: readDigest(request),
  input,
  ...(debounce && { debounce }),
});

export const makeHandler = <R extends PluginRequest>(
  request: R,
  run: (payload: Rpc.Payload<R>, host: RequestHost) => Answer<R>
) => ({ [request._tag]: { ...describeRequest(request), hook: runHook(request, run as RequestHook, run) } });

export const definePlugin = <
  const N extends string,
  K extends Dict.ReadonlyRecord<string, PluginKey> = Record<never, never>,
  D = unknown,
  I = D,
  H extends readonly PluginRequest[] = [],
  T extends Dict.ReadonlyRecord<string, unknown> = Record<never, never>,
>(
  plugin: {
    name: N;
    page?: {
      title: string;
      schema: Schema.Codec<D, I>;
      read: (context: PluginContext<PluginSettings<K, N>> & PageHost) => Promise<D>;
      watch?: string[];
    };
    cli?: Record<string, CliVerb>;
    runner?: RunnerFactory<PluginSettings<K, N>>;
    handlers?: Record<string, typeof Handle.Type & { hook: RequestHook }>;
    env?: readonly string[];
    handles?: H;
    hooks?: RequestHooks<K, Requests & { [C in H[number] as C['_tag']]: C }>;
    tools?: { [N in keyof T]: PluginTool<T[N], RequestContext<K>> };
  } & (Record<never, never> extends K ? { keys?: K } : { keys: K })
) => {
  const { name, keys = {}, handles = [], hooks = {} } = plugin;
  const tools = (plugin.tools ?? {}) as Dict.ReadonlyRecord<string, PluginTool<unknown, RequestContext<K>>>;
  const own: Dict.ReadonlyRecord<string, PluginKey> = keys;
  for (const [key, value] of Dict.toEntries(own))
    if (key !== name && (Schema.isSchema(value) || value.at.some(at => at === 'workflow' || at === 'step')))
      throw new Error(`plugin ${name}: key ${key} cannot sit in workflow or step; use the key ${name}`);
  const declared = new Map(handles.map(request => [request._tag, request]));
  if (declared.size < handles.length) throw new Error(`plugin ${name} lists a request twice in handles`);
  const given = Dict.filter(hooks as Dict.ReadonlyRecord<string, RequestHook | undefined>, Predicate.isNotUndefined);
  for (const request of declared.keys())
    if (!Object.hasOwn(given, request)) throw new Error(`plugin ${name} lists ${request} in handles without a hook`);
  const open = async (host: RequestHost, tag?: string) => ({
    ...Struct.pick(host, [
      'caller',
      'subject',
      'operation',
      'files',
      'log',
      'signal',
      'call',
      'tracker',
      'env',
      'write',
    ]),
    ...(host.claim && { claim: host.claim }),
    keys: Dict.fromEntries(
      await Promise.all(
        Dict.collect(tag === 'instances.changed' ? Dict.filter(own, Schema.isSchema) : own, async (key, value) => {
          if (Schema.isSchema(value)) return [key, host.settings] as const;
          if (!value.at.some(at => at !== 'on' && wrapping.has(at))) return [key, undefined] as const;
          const found = key === name ? host.key : await host.claim?.('settings', '', key);
          return [key, Schema.decodeUnknownSync(value.schema)(found ?? {})] as const;
        })
      )
    ),
  });
  const on: Partial<Record<(typeof sent)[keyof typeof sent]['hook'], RequestHook>> = {};
  const handlers: Record<string, typeof Handle.Type & { hook: RequestHook }> = { ...plugin.handlers };
  for (const [tag, hook] of Dict.toEntries(given)) {
    const shipped = Object.hasOwn(sent, tag) ? sent[tag as keyof typeof sent] : undefined;
    const request = shipped?.request ?? declared.get(tag);
    if (!request) throw new Error(`plugin ${name} hooks ${tag}; list its request in handles`);
    const run = runHook(request, async (payload, host) => hook(payload, (await open(host, tag)) as never), hook);
    if (Object.hasOwn(handlers, tag)) throw new Error(`plugin ${name} handles ${tag} twice`);
    if (shipped) on[shipped.hook] = run;
    else {
      handlers[tag] = { ...describeRequest(request), hook: run };
    }
  }
  for (const tool of Object.keys(tools))
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(tool)) throw new Error(`plugin ${name}: invalid tool name ${tool}`);
  if (!Dict.isEmptyRecord(tools) && Object.hasOwn(handlers, CallTool._tag))
    throw new Error(`plugin ${name} handles ${CallTool._tag} twice`);
  if (!Dict.isEmptyRecord(tools))
    handlers[CallTool._tag] = {
      ...describeRequest(CallTool),
      tools: Dict.map(tools, t => ({
        description: t.description,
        input: makeJsonSchema(t.input) as Record<string, unknown>,
      })),
      hook: runHook(
        CallTool,
        async (payload, host) => {
          const { id, instance, attempt, session, tool, input } = payload as Rpc.Payload<typeof CallTool>;
          const found = Object.hasOwn(tools, tool) ? tools[tool] : undefined;
          if (!found) throw new Refused({ reason: `plugin ${name} has no tool ${tool}` });
          const decoded = Schema.decodeUnknownResult(found.input, { onExcessProperty: 'error' })(input);
          if (Result.isFailure(decoded)) throw new Refused({ reason: `${name}.${tool}: ${decoded.failure.message}` });
          const { run } = await host.call(engine.readRun, { id, ...(instance !== undefined && { instance }) });
          if (!isOnSubject(run)) throw new Refused({ reason: 'tools for source-free runs are not supported yet' });
          const context = (await open(host)) as RequestContext<K>;
          host.signal.throwIfAborted();
          return found.run(decoded.success, {
            ...context,
            run: {
              ...Struct.omit(run, ['attempt']),
              ...((attempt === session || (run.status === 'running' && run.attempt === attempt)) && { attempt }),
            },
            session,
            ...Struct.pick(host, ['env', 'files', 'repo', 'readFile']),
          });
        },
        async () => {}
      ),
    };
  const claims: (Omit<KeyClaim, 'plugin' | 'at'> & { at: KeyLocation | 'on' })[] = Dict.collect(own, (key, value) =>
    Schema.isSchema(value) ? [] : value.at.map(at => ({ at, key, schema: value.schema }))
  ).flat();
  return {
    name: name as string,
    ...(plugin.page && { page: plugin.page }),
    ...(plugin.cli && { cli: plugin.cli }),
    ...(plugin.runner && { runner: plugin.runner }),
    ...(plugin.env && { env: plugin.env }),
    ...(Schema.isSchema(own[name]) && { settingsSchema: own[name] }),
    ...(claims.length > 0 && { claims }),
    ...(Object.keys(on).length > 0 && { on }),
    ...(!Dict.isEmptyRecord(handlers) && { handles: handlers }),
  };
};

export type { RequestContext, RequestHost, RequestHook } from './requests.ts';
