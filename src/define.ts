import { Predicate, type Redacted, Record, Result, Schema, Struct } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { Applied } from './event.ts';
import type { KeyLocation } from './keys.ts';
import type { FieldProposal } from './proposal.ts';
import {
  type Binding,
  Events,
  type ReadInstances,
  runCodec,
  readRequest,
  type PluginRequest,
  type Requests,
  sent,
} from './requests.ts';

type Need = PluginRequest | { request: PluginRequest; optional: true };
type Key =
  | Schema.Top
  | { at: readonly ('settings' | 'workflow' | 'step' | 'on')[]; schema: Schema.Codec<unknown, unknown> };
type Call<R> = (payload: Rpc.Payload<R>) => Promise<Rpc.Success<R>>;

export type RequestContext<K, N> = Binding & {
  keys: {
    [P in keyof K]: K[P] extends Schema.Top
      ? K[P]['Type']
      : K[P] extends { at: readonly 'on'[] }
        ? undefined
        : K[P] extends { schema: Schema.Top }
          ? K[P]['schema']['Type']
          : never;
  };
  needs: { [P in keyof N]: N[P] extends { request: infer R; optional: true } ? Call<R> | undefined : Call<N[P]> };
  files: { dir: string };
  meta: { read(): unknown };
  log(line: string): void;
  signal: AbortSignal;
};

type Contracts<H extends readonly PluginRequest[]> = { [R in H[number] as R['_tag']]: R };
type Hooks<C, T> = {
  [R in keyof T]?: (
    payload: Rpc.Payload<T[R]>,
    context: C
  ) => [Rpc.SuccessChunk<T[R]>] extends [never] ? Promise<Rpc.Success<T[R]>> : AsyncIterable<Rpc.SuccessChunk<T[R]>>;
};
type AuthorHook = (
  payload: unknown,
  context: RequestContext<unknown, unknown>
) => Promise<unknown> | AsyncIterable<unknown>;

export type RequestHost = Omit<RequestContext<unknown, unknown>, 'keys' | 'needs'> & {
  settings: unknown;
  key: unknown;
  claim: (at: KeyLocation, name: string, key: string, step?: string) => Promise<unknown>;
  env: Readonly<Record<string, Redacted.Redacted>>;
  repo: string;
  handled: readonly string[];
  need: (request: string, payload: unknown, schema?: PluginRequest) => Promise<unknown>;
  write: (issue: number, proposal: typeof FieldProposal.Type) => Promise<typeof Applied.Type>;
  readInstances: () => Promise<Rpc.Success<typeof ReadInstances>>;
};
type WatchHost = Pick<RequestHost, 'files' | 'log' | 'handled' | 'need' | 'readInstances'> & {
  deliver: (delivery: {
    instance: string;
    events: (typeof Events.successSchema.success.Type)['event'][];
  }) => Promise<unknown>;
};
export type RequestHook = (payload: unknown, host: RequestHost) => Promise<unknown>;

export const optional = <R extends PluginRequest>(request: R) => ({ request, optional: true as const });

const runHook = <R extends PluginRequest, C>(
  request: R,
  open: (host: RequestHost) => C | Promise<C>,
  run: (payload: Rpc.Payload<R>, context: C) => Promise<unknown> | AsyncIterable<unknown>
): RequestHook => {
  const { name, payload, success, error } = readRequest(request);
  return async (input, host) => {
    const decoded = runCodec(name, 'payload', payload, 'decode', input) as Rpc.Payload<R>;
    const context = await open(host);
    const result = await Promise.resolve(run(decoded, context)).catch((thrown: unknown) => {
      if (Schema.is(error)(thrown)) throw thrown;
      throw new Error(`${name} threw outside its error schema: ${String(thrown)}`, { cause: thrown });
    });
    return runCodec(name, 'result', success, 'encode', result);
  };
};

export const makeHandler = <R extends PluginRequest>(
  request: R,
  run: (payload: Rpc.Payload<R>, host: RequestHost) => Promise<Rpc.Success<R>>
) => {
  const { name, digest } = readRequest(request);
  return { hooks: { [name]: runHook(request, host => host, run) }, handles: { [name]: digest } };
};

export const definePlugin = <
  K extends Record.ReadonlyRecord<string, Key>,
  N extends Record.ReadonlyRecord<string, Need>,
  H extends readonly PluginRequest[] = [],
>(
  plugin: {
    name: string;
    handles?: H;
    hooks?: Hooks<RequestContext<K, N>, Requests & Contracts<H>>;
  } & ({} extends K ? { keys?: K } : { keys: K }) &
    ({} extends N ? { needs?: N } : { needs: N })
) => {
  const { name, keys = {}, needs = {}, handles = [], hooks = {} } = plugin;
  const own: Record.ReadonlyRecord<string, Key> = keys;
  for (const [key, value] of Record.toEntries(own))
    if (key !== name && (Schema.isSchema(value) || value.at.some(at => at === 'workflow' || at === 'step')))
      throw new Error(`plugin ${name}: key ${key} can sit in settings or on only; the key ${name} can sit anywhere`);
  const readKey = async (key: string, value: Key, host: RequestHost) => {
    if (Schema.isSchema(value)) return host.settings;
    if (value.at.every(at => at === 'on')) return undefined;
    return Schema.decodeUnknownSync(value.schema)(
      (key === name ? host.key : await host.claim('settings', '', key)) ?? {}
    );
  };
  const listed: Record.ReadonlyRecord<string, Need> = needs;
  const wanted = Record.map(listed, need => ('optional' in need ? need : { request: need }));
  const call = ({ handled, need }: Pick<RequestHost, 'handled' | 'need'>) =>
    Record.map(wanted, ({ request }) => {
      const requested = readRequest(request).name;
      return handled.includes(requested) ? (value: unknown) => need(requested, value, request) : undefined;
    });
  const open = async (host: RequestHost) => ({
    ...Struct.pick(host, ['caller', 'subject', 'operation', 'files', 'meta', 'log', 'signal']),
    keys: Record.fromEntries(
      await Promise.all(Record.collect(own, async (key, value) => [key, await readKey(key, value, host)] as const))
    ),
    needs: call(host),
  });
  const stream = (hook: AuthorHook) => async (host: WatchHost) => {
    const controller = new AbortController();
    const { signal } = controller;
    const binding = { caller: 'engine', subject: undefined, operation: 'events' };
    const context = { ...binding, keys: {}, needs: call(host), files: host.files, meta: { read: () => undefined } };
    const produced = hook(undefined, { ...context, log: host.log, signal });
    if (Predicate.isPromise(produced)) throw new Error(`plugin ${name}: hook events with an async function*`);
    const items = produced[Symbol.asyncIterator]();
    const pump = async () => {
      for (let next = await items.next(); !next.done && !signal.aborted; next = await items.next()) {
        const { instance, event } = Schema.decodeUnknownSync(Events.successSchema.success)(next.value);
        const result = await host.deliver({ instance, events: [event] });
        if (Predicate.hasProperty(result, 'why')) host.log(String(result.why));
      }
    };
    const pumped = pump().catch((e: Error) => host.log(`events ended: ${e.message}`));
    return async () => {
      controller.abort();
      await Promise.all([items.return?.(), pumped]);
    };
  };
  const contracts = new Map(handles.map(request => [readRequest(request).name, request]));
  const given = Record.filter(hooks as Record.ReadonlyRecord<string, AuthorHook | undefined>, Predicate.isNotUndefined);
  const [handled, sends] = Record.partition(given, (hook, request) => {
    const shipped = Object.hasOwn(sent, request) ? sent[request]!.request : undefined;
    const contract = shipped ?? contracts.get(request);
    if (!contract) throw new Error(`plugin ${name} hooks ${request}; list its request in handles`);
    return (shipped ? Result.fail : Result.succeed)(hook);
  });
  const { events, ...on } = sends;
  const claims = Record.collect(own, (key, value) =>
    Schema.isSchema(value) ? [] : value.at.map(at => ({ at, key, schema: value.schema }))
  ).flat();
  return {
    name,
    ...(Schema.isSchema(own[name]) && { settingsSchema: own[name] }),
    ...(claims.length > 0 && { claims }),
    ...(!Record.isEmptyRecord(on) && {
      on: Record.mapEntries(on, (hook, request) => [sent[request]!.hook, runHook(sent[request]!.request, open, hook)]),
    }),
    ...(events && { watch: stream(events) }),
    needs: Record.map(wanted, ({ request, ...rest }) => {
      const { name: requested, digest } = readRequest(request);
      return { ...rest, request: requested, digest };
    }),
    ...(!Record.isEmptyRecord(handled) && {
      hooks: Record.map(handled, (hook, request) => runHook(contracts.get(request)!, open, hook)),
      handles: Record.map(handled, (_, request) => readRequest(contracts.get(request)!).digest),
    }),
  };
};
