import { setTimeout as sleep } from 'node:timers/promises';
import { Predicate, type Redacted, Record, Schema, Struct } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { Applied, Event } from './event.ts';
import type { KeyLocation } from './keys.ts';
import type { FieldProposal } from './proposal.ts';
import {
  type Binding,
  Events,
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
type NeedCall<R> = (payload: Rpc.Payload<R>) => Promise<Rpc.Success<R>>;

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
  ) => [Rpc.SuccessChunk<T[R]>] extends [never] ? Promise<Rpc.Success<T[R]>> : AsyncIterable<Rpc.SuccessChunk<T[R]>>;
};

export type RequestHost = Omit<RequestContext<unknown, unknown>, 'keys' | 'needs' | 'meta'> & {
  settings: unknown;
  env: Readonly<Record<string, Redacted.Redacted>>;
  handled: readonly string[];
  need: (request: string, payload: unknown, schema?: PluginRequest) => Promise<unknown>;
} & Partial<{
    repo: string;
    key: unknown;
    meta: RequestContext<unknown, unknown>['meta'];
    claim: (at: KeyLocation, name: string, key: string, step?: string) => Promise<unknown>;
    write: (issue: number, proposal: typeof FieldProposal.Type) => Promise<typeof Applied.Type>;
    readInstances: () => Promise<Rpc.Success<typeof ReadInstances>>;
  }>;
export type RequestHook = (payload: unknown, host: RequestHost) => Promise<unknown>;

export const optional = <R extends PluginRequest>(request: R) => ({ request, optional: true as const });

const runHook =
  (request: PluginRequest, run: (payload: unknown, host: RequestHost) => unknown): RequestHook =>
  (input, host) =>
    runRequest(request._tag, request, 'decode', input, async payload => run(payload, host));

export const makeHandler = <R extends PluginRequest>(
  request: R,
  run: (payload: Rpc.Payload<R>, host: RequestHost) => Promise<Rpc.Success<R>>
) => ({ [request._tag]: { digest: readDigest(request), hook: runHook(request, run as RequestHook) } });

export const definePlugin = <
  K extends Record.ReadonlyRecord<string, PluginKey>,
  N extends Record.ReadonlyRecord<string, PluginRequest | { request: PluginRequest; optional: true }>,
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
  const listed: Record.ReadonlyRecord<string, PluginRequest | { request: PluginRequest; optional: true }> = needs;
  const wanted = Record.map(listed, need => ('optional' in need ? need : { request: need }));
  const declared = new Map<string, PluginRequest>();
  for (const request of [...handles, ...Record.values(wanted).map(need => need.request)])
    if (readRequest(request).stream) throw new Error(`plugin ${name}: ${request._tag} streams; only events streams`);
  for (const request of handles) {
    if (declared.has(request._tag)) throw new Error(`plugin ${name} lists ${request._tag} twice in handles`);
    declared.set(request._tag, request);
  }
  const given = Record.filter(
    hooks as Record.ReadonlyRecord<string, RequestHook | undefined>,
    Predicate.isNotUndefined
  );
  for (const request of declared.keys())
    if (!Object.hasOwn(given, request)) throw new Error(`plugin ${name} lists ${request} in handles without a hook`);
  const open = async (host: RequestHost, events = false) => ({
    ...Struct.pick(host, ['caller', 'subject', 'operation', 'files', 'log', 'signal']),
    meta: { read: () => host.meta?.read() },
    keys: Record.fromEntries(
      await Promise.all(
        Record.collect(events ? Record.filter(own, Schema.isSchema) : own, async (key, value) => {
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
  const on: Partial<Record<'status' | 'session', RequestHook>> = {};
  const handlers: Record<string, { digest: string; hook: RequestHook }> = {};
  let events: RequestHook | undefined;
  for (const [tag, hook] of Record.toEntries(given)) {
    const shipped = Object.hasOwn(sent, tag) ? sent[tag as keyof typeof sent] : undefined;
    const request = shipped?.request ?? declared.get(tag);
    if (!request) throw new Error(`plugin ${name} hooks ${tag}; list its request in handles`);
    const run = runHook(request, async (payload, host) => hook(payload, (await open(host)) as never));
    if (shipped?.hook === 'watch') events = hook;
    else if (shipped) on[shipped.hook] = run;
    else handlers[tag] = { digest: readDigest(request), hook: run };
  }
  const decode = Schema.decodeUnknownSync(readRequest(Events).success);
  const watch =
    (hook: RequestHook) =>
    async (host: RequestHost & { deliver: (delivery: { instance: string; events: Event[] }) => Promise<unknown> }) => {
      const pumped = (async () => {
        for (let failures = 0; !host.signal.aborted;)
          try {
            const items = (await hook(undefined, (await open(host, true)) as never)) as AsyncIterable<unknown>;
            for await (const item of items) {
              if (host.signal.aborted) break;
              const { instance, event } = decode(item) as typeof Events.successSchema.success.Type;
              const result = await host.deliver({ instance, events: [event] });
              if (Predicate.hasProperty(result, 'why')) host.log(String(result.why));
              failures = 0;
            }
            return;
          } catch (error) {
            const ms = Math.min(60_000, 100 * 2 ** failures++);
            host.log(
              `events failed, restarting in ${ms} ms: ${error instanceof Error ? error.message : String(error)}`
            );
            await sleep(ms, undefined, { signal: host.signal }).catch(() => undefined);
          }
      })();
      return () => pumped;
    };
  const claims = Record.collect(own, (key, value) =>
    Schema.isSchema(value) ? [] : value.at.map(at => ({ at, key, schema: value.schema }))
  ).flat();
  return {
    name,
    ...(Schema.isSchema(own[name]) && { settingsSchema: own[name] }),
    ...(claims.length > 0 && { claims }),
    ...(Object.keys(on).length > 0 && { on }),
    ...(events && { watch: watch(events) }),
    needs: Record.map(wanted, ({ request, ...rest }) => ({
      ...rest,
      request: request._tag,
      digest: readDigest(request),
    })),
    ...(!Record.isEmptyRecord(handlers) && { handles: handlers }),
  };
};
