import { Predicate, type Redacted, Record, Result, Schema, SchemaRepresentation, Struct } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { Applied } from './event.ts';
import type { KeyLocation } from './keys.ts';
import type { FieldProposal } from './proposal.ts';
import {
  type Binding,
  CallTool,
  engine,
  type Handle,
  readDigest,
  readRequest,
  runRequest,
  type PluginRequest,
  Refused,
  type Requests,
  type RunView,
  sent,
  type TrackerBinding,
} from './requests.ts';

type PluginKey =
  | Schema.Top
  | { at: readonly ('settings' | 'workflow' | 'step' | 'on')[]; schema: Schema.Codec<unknown, unknown> };
type Answer<R> = [Rpc.SuccessChunk<R>] extends [never] ? Promise<Rpc.Success<R>> : AsyncIterable<Rpc.SuccessChunk<R>>;

export type RequestContext<K> = Binding & {
  keys: {
    [P in keyof K]: K[P] extends { at: readonly 'on'[] }
      ? undefined
      : Schema.Schema.Type<K[P] extends { schema: infer S } ? S : K[P]>;
  };
  call: <R extends PluginRequest>(request: R, input: Rpc.Payload<R>) => Promise<Awaited<Answer<R>>>;
  files: { dir: string };
  claim?: (at: KeyLocation, name: string, key: string, step?: string) => Promise<unknown>;
  log(line: string): void;
  signal: AbortSignal;
  tracker?: typeof TrackerBinding.Type;
};

type RequestHooks<K, T> = {
  [R in keyof T]?: (
    payload: Rpc.Payload<T[R]>,
    context: RequestContext<
      R extends 'instances.changed' ? { [P in keyof K as K[P] extends Schema.Top ? P : never]: K[P] } : K
    >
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

export type RequestHost = Omit<RequestContext<unknown>, 'keys' | 'files'> & {
  settings: unknown;
  env: Readonly<Record<string, Redacted.Redacted>>;
  files: RequestContext<unknown>['files'] & {
    read: (path: string) => Promise<string | undefined>;
    write: (path: string, text: string) => Promise<void>;
  };
} & Partial<{
    send: (request: string, digest: string, input: unknown, signal?: AbortSignal) => Promise<unknown>;
    repo: string;
    key: unknown;
    write: (issue: number, proposal: typeof FieldProposal.Type) => Promise<typeof Applied.Type>;
    readFile: (ref: string) => Promise<{ bytes: Uint8Array; type: 'image/png' | 'image/jpeg' }>;
  }>;
export type RequestHook = (payload: unknown, host: RequestHost) => Promise<unknown>;

const runHook = (
  request: PluginRequest,
  run: (payload: unknown, host: RequestHost) => unknown,
  hook: unknown
): RequestHook => {
  const stream = readRequest(request).stream;
  if (stream !== (Object.prototype.toString.call(hook) === '[object AsyncGeneratorFunction]'))
    throw new Error(
      `${request._tag} ${stream ? 'streams; hook it with an async function*' : 'answers once; hook it without a generator'}`
    );
  return (input, host) => runRequest(request._tag, request, 'decode', input, async payload => run(payload, host));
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

export const makeHandler = <R extends PluginRequest>(
  request: R,
  run: (payload: Rpc.Payload<R>, host: RequestHost) => Answer<R>
) => ({ [request._tag]: { ...describeRequest(request), hook: runHook(request, run as RequestHook, run) } });

export const definePlugin = <
  K extends Record.ReadonlyRecord<string, PluginKey>,
  H extends readonly PluginRequest[] = [],
  T extends Record.ReadonlyRecord<string, unknown> = Record<never, never>,
>(
  plugin: {
    name: string;
    env?: readonly string[];
    handles?: H;
    hooks?: RequestHooks<K, Requests & { [C in H[number] as C['_tag']]: C }>;
    tools?: { [N in keyof T]: PluginTool<T[N], RequestContext<K>> };
  } & (Record<never, never> extends K ? { keys?: K } : { keys: K })
) => {
  const { name, keys = {}, handles = [], hooks = {} } = plugin;
  const tools = (plugin.tools ?? {}) as Record.ReadonlyRecord<string, PluginTool<unknown, RequestContext<K>>>;
  const own: Record.ReadonlyRecord<string, PluginKey> = keys;
  for (const [key, value] of Record.toEntries(own))
    if (key !== name && (Schema.isSchema(value) || value.at.some(at => at === 'workflow' || at === 'step')))
      throw new Error(`plugin ${name}: key ${key} can sit in settings or on only; the key ${name} can sit anywhere`);
  const declared = new Map(handles.map(request => [request._tag, request]));
  if (declared.size < handles.length) throw new Error(`plugin ${name} lists a request twice in handles`);
  const given = Record.filter(
    hooks as Record.ReadonlyRecord<string, RequestHook | undefined>,
    Predicate.isNotUndefined
  );
  for (const request of declared.keys())
    if (!Object.hasOwn(given, request)) throw new Error(`plugin ${name} lists ${request} in handles without a hook`);
  const open = async (host: RequestHost, tag?: string) => ({
    ...Struct.pick(host, ['caller', 'subject', 'operation', 'files', 'log', 'signal', 'call', 'tracker']),
    ...(host.claim && { claim: host.claim }),
    keys: Record.fromEntries(
      await Promise.all(
        Record.collect(tag === 'instances.changed' ? Record.filter(own, Schema.isSchema) : own, async (key, value) => {
          if (Schema.isSchema(value)) return [key, host.settings] as const;
          if (value.at.every(at => at === 'on')) return [key, undefined] as const;
          const found = key === name ? host.key : await host.claim?.('settings', '', key);
          return [key, Schema.decodeUnknownSync(value.schema)(found ?? {})] as const;
        })
      )
    ),
  });
  const on: Partial<Record<(typeof sent)[keyof typeof sent]['hook'], RequestHook>> = {};
  const handlers: Record<string, typeof Handle.Type & { hook: RequestHook }> = {};
  for (const [tag, hook] of Record.toEntries(given)) {
    const shipped = Object.hasOwn(sent, tag) ? sent[tag as keyof typeof sent] : undefined;
    const request = shipped?.request ?? declared.get(tag);
    if (!request) throw new Error(`plugin ${name} hooks ${tag}; list its request in handles`);
    const run = runHook(request, async (payload, host) => hook(payload, (await open(host, tag)) as never), hook);
    if (shipped) on[shipped.hook] = run;
    else handlers[tag] = { ...describeRequest(request), hook: run };
  }
  for (const tool of Object.keys(tools))
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(tool)) throw new Error(`plugin ${name}: invalid tool name ${tool}`);
  if (!Record.isEmptyRecord(tools))
    handlers[CallTool._tag] = {
      ...describeRequest(CallTool),
      tools: Record.map(tools, t => ({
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
  const claims = Record.collect(own, (key, value) =>
    Schema.isSchema(value) ? [] : value.at.map(at => ({ at, key, schema: value.schema }))
  ).flat();
  return {
    name,
    ...(plugin.env && { env: plugin.env }),
    ...(Schema.isSchema(own[name]) && { settingsSchema: own[name] }),
    ...(claims.length > 0 && { claims }),
    ...(Object.keys(on).length > 0 && { on }),
    ...(!Record.isEmptyRecord(handlers) && { handles: handlers }),
  };
};
