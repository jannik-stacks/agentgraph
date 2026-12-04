import { setTimeout as sleep } from 'node:timers/promises';
import { Predicate, type Redacted, Record, Schema, Struct } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { Applied, Event } from './event.ts';
import type { KeyLocation } from './keys.ts';
import type { FieldProposal } from './proposal.ts';
import {
  type Binding,
  type engineRequests,
  type Events,
  type ReadInstances,
  readDigest,
  readRequest,
  runRequest,
  type PluginRequest,
  type Requests,
  sent,
} from './requests.ts';

type PluginKey =
  | Schema.Top
  | { at: readonly ('settings' | 'workflow' | 'step' | 'on')[]; schema: Schema.Codec<unknown, unknown> };
type Answer<R> = [Rpc.SuccessChunk<R>] extends [never] ? Promise<Rpc.Success<R>> : AsyncIterable<Rpc.SuccessChunk<R>>;
type NeedCall<R> = (payload: Rpc.Payload<R>) => Promise<Awaited<Answer<R>>>;
export type Engine = { [P in keyof typeof engineRequests]: NeedCall<(typeof engineRequests)[P]> };

export type RequestContext<K, N> = Binding & {
  keys: {
    [P in keyof K]: K[P] extends { at: readonly 'on'[] }
      ? undefined
      : Schema.Schema.Type<K[P] extends { schema: infer S } ? S : K[P]>;
  };
  needs: {
    [P in keyof N]: N[P] extends { request: infer R; optional: true } ? NeedCall<R> | undefined : NeedCall<N[P]>;
  };
  files: { dir: string };
  meta: { read(): unknown };
  log(line: string): void;
  signal: AbortSignal;
};

type RequestHooks<K, N, T> = {
  [R in keyof T]?: (
    payload: Rpc.Payload<T[R]>,
    context: RequestContext<R extends 'events' ? { [P in keyof K as K[P] extends Schema.Top ? P : never]: K[P] } : K, N>
  ) => Answer<T[R]>;
};

export type RequestHost = Omit<RequestContext<unknown, unknown>, 'keys' | 'needs' | 'meta'> & {
  settings: unknown;
  env: Readonly<Record<string, Redacted.Redacted>>;
  handled: readonly string[];
  need: (request: string, payload: unknown, schema?: PluginRequest, signal?: AbortSignal) => Promise<unknown>;
} & Partial<{
    repo: string;
    tracker: { plugin: string; dir?: string; trust?: readonly string[]; as?: string; studio?: string };
    key: unknown;
    meta: RequestContext<unknown, unknown>['meta'];
    claim: (at: KeyLocation, name: string, key: string, step?: string) => Promise<unknown>;
    write: (issue: number, proposal: typeof FieldProposal.Type) => Promise<typeof Applied.Type>;
    readInstances: () => Promise<Rpc.Success<typeof ReadInstances>>;
    engine: Engine;
  }>;
export type RequestHook = (payload: unknown, host: RequestHost) => Promise<unknown>;

export const optional = <R extends PluginRequest>(request: R) => ({ request, optional: true as const });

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

const describeRequest = (request: PluginRequest) => ({
  digest: readDigest(request),
  ...(readRequest(request).stream && { stream: true as const }),
});

export const makeHandler = <R extends PluginRequest>(
  request: R,
  run: (payload: Rpc.Payload<R>, host: RequestHost) => Answer<R>
) => ({ [request._tag]: { ...describeRequest(request), hook: runHook(request, run as RequestHook, run) } });

export const makeWatch =
  (events: RequestHook) =>
  async (host: RequestHost & { deliver: (delivery: { instance: string; events: Event[] }) => unknown }) => {
    const pumped = (async () => {
      for (let failures = 0; !host.signal.aborted;)
        try {
          const items = (await events(undefined, host)) as AsyncIterable<Rpc.SuccessChunk<typeof Events>>;
          for await (const { instance, event } of items) {
            if (host.signal.aborted) break;
            const result = await host.deliver({ instance, events: [event] });
            if (Predicate.hasProperty(result, 'why')) host.log(String(result.why));
            failures = 0;
          }
          return;
        } catch (error) {
          const ms = Math.min(60_000, 100 * 2 ** failures++);
          host.log(`events failed, restarting in ${ms} ms: ${error instanceof Error ? error.message : String(error)}`);
          await sleep(ms, undefined, { signal: host.signal }).catch(() => undefined);
        }
    })();
    return () => pumped;
  };

type Needs = Record.ReadonlyRecord<string, PluginRequest | { request: PluginRequest; optional: true }>;

const readNeeds = (needs: Needs) => Record.map(needs, need => ('optional' in need ? need : { request: need }));

export const formatNeeds = (needs: Needs) =>
  Record.map(readNeeds(needs), ({ request, ...rest }) => ({
    ...rest,
    request: request._tag,
    ...describeRequest(request),
  }));

export const definePlugin = <
  K extends Record.ReadonlyRecord<string, PluginKey>,
  N extends Needs,
  H extends readonly PluginRequest[] = [],
>(
  plugin: {
    name: string;
    handles?: H;
    hooks?: RequestHooks<K, N, Requests & { [C in H[number] as C['_tag']]: C }>;
  } & (Record<never, never> extends K ? { keys?: K } : { keys: K }) &
    (Record<never, never> extends N ? { needs?: N } : { needs: N })
) => {
  const { name, keys = {}, needs = {}, handles = [], hooks = {} } = plugin;
  const own: Record.ReadonlyRecord<string, PluginKey> = keys;
  for (const [key, value] of Record.toEntries(own))
    if (key !== name && (Schema.isSchema(value) || value.at.some(at => at === 'workflow' || at === 'step')))
      throw new Error(`plugin ${name}: key ${key} can sit in settings or on only; the key ${name} can sit anywhere`);
  const wanted = readNeeds(needs);
  const declared = new Map(handles.map(request => [request._tag, request]));
  if (declared.size < handles.length) throw new Error(`plugin ${name} lists a request twice in handles`);
  const given = Record.filter(
    hooks as Record.ReadonlyRecord<string, RequestHook | undefined>,
    Predicate.isNotUndefined
  );
  for (const request of declared.keys())
    if (!Object.hasOwn(given, request)) throw new Error(`plugin ${name} lists ${request} in handles without a hook`);
  const open = async (host: RequestHost, tag?: string) => ({
    ...Struct.pick(host, ['caller', 'subject', 'operation', 'files', 'log', 'signal']),
    meta: { read: () => host.meta?.read() },
    keys: Record.fromEntries(
      await Promise.all(
        Record.collect(tag === 'events' ? Record.filter(own, Schema.isSchema) : own, async (key, value) => {
          if (Schema.isSchema(value)) return [key, host.settings] as const;
          if (value.at.every(at => at === 'on')) return [key, undefined] as const;
          const found = key === name ? host.key : await host.claim?.('settings', '', key);
          return [key, Schema.decodeUnknownSync(value.schema)(found ?? {})] as const;
        })
      )
    ),
    needs: Record.map(wanted, ({ request }) =>
      host.handled.includes(request._tag) ? (value: unknown) => host.need(request._tag, value, request) : undefined
    ),
  });
  const on: Partial<Record<(typeof sent)[keyof typeof sent]['hook'], RequestHook>> = {};
  const handlers: Record<string, { digest: string; stream?: true; hook: RequestHook }> = {};
  for (const [tag, hook] of Record.toEntries(given)) {
    const shipped = Object.hasOwn(sent, tag) ? sent[tag as keyof typeof sent] : undefined;
    const request = shipped?.request ?? declared.get(tag);
    if (!request) throw new Error(`plugin ${name} hooks ${tag}; list its request in handles`);
    const run = runHook(request, async (payload, host) => hook(payload, (await open(host, tag)) as never), hook);
    if (shipped) on[shipped.hook] = run;
    else handlers[tag] = { ...describeRequest(request), hook: run };
  }
  const claims = Record.collect(own, (key, value) =>
    Schema.isSchema(value) ? [] : value.at.map(at => ({ at, key, schema: value.schema }))
  ).flat();
  return {
    name,
    ...(Schema.isSchema(own[name]) && { settingsSchema: own[name] }),
    ...(claims.length > 0 && { claims }),
    ...(Object.keys(on).length > 0 && { on }),
    ...(on.events && { watch: makeWatch(on.events) }),
    needs: formatNeeds(needs),
    ...(!Record.isEmptyRecord(handlers) && { handles: handlers }),
  };
};
