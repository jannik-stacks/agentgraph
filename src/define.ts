import { Array, Predicate, Record, Schema } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { KeyLocation } from './keys.ts';
import type { PluginManifest } from './remote-plugin.ts';
import { Events, type HandlerHost, handled, readRequest, type Request, type Requests, sent } from './requests.ts';

type Key = Schema.Top | { at: readonly (KeyLocation | 'on')[]; schema: Schema.Top };
type Need = Request | { request: Request; optional: true };
type Call<R> = (payload: Rpc.Payload<R>) => Promise<Rpc.Success<R>>;

export type Context<K, N> = {
  keys: { [P in keyof K]: K[P] extends Schema.Top ? K[P]['Type'] : undefined };
  needs: { [P in keyof N]: N[P] extends { request: infer R; optional: true } ? Call<R> | undefined : Call<N[P]> };
  files: { dir: string };
  meta: { read(): unknown };
  log(line: string): void;
  signal: AbortSignal;
};

type Hooks<C> = {
  [R in keyof Requests]?: (
    payload: Rpc.Payload<Requests[R]>,
    context: C
  ) => [Rpc.SuccessChunk<Requests[R]>] extends [never]
    ? Promise<Rpc.Success<Requests[R]>>
    : AsyncIterable<Rpc.SuccessChunk<Requests[R]>>;
};
type Hook = (payload: unknown, context: Context<unknown, unknown>) => Promise<unknown> | AsyncIterable<unknown>;
type Host = Omit<Context<unknown, unknown>, 'keys' | 'needs'> & Pick<HandlerHost, 'write'> & { settings: unknown };
type Deliver = (delivery: { instance: string; events: unknown[] }) => Promise<unknown>;
type WatchHost = Pick<Host, 'files' | 'log'> & Pick<HandlerHost, 'readInstances'> & { deliver: Deliver };

export const optional = <R extends Request>(request: R) => ({ request, optional: true as const });

export const definePlugin = <
  K extends Record.ReadonlyRecord<string, Key>,
  N extends Record.ReadonlyRecord<string, Need>,
>(plugin: {
  name: string;
  keys?: K;
  needs?: N;
  hooks?: Hooks<Context<K, N>>;
}) => {
  const { name, keys = {}, needs = {}, hooks = {} } = plugin;
  const own: Record.ReadonlyRecord<string, Key> = keys;
  const claims = Array.flatMap(Record.toEntries(own), ([key, place]) => {
    if (!Schema.isSchema(place)) return Array.map(place.at, at => ({ at, key, schema: place.schema }));
    if (key !== name) throw new Error(`plugin ${name}: key ${key} needs a place; only the key ${name} has one`);
    return [];
  });
  const listed: Record.ReadonlyRecord<string, Need> = needs;
  const wanted = Record.map(listed, need => ('optional' in need ? need : { request: need }));
  const call = (host: Partial<HandlerHost>) =>
    Record.map(wanted, ({ request }) => {
      const { name: requested, payload, success } = readRequest(request);
      const handle = handled[requested];
      const decode = Schema.decodeUnknownSync(success);
      return handle && ((value: unknown) => handle(Schema.encodeUnknownSync(payload)(value), host).then(decode));
    });
  const lower = ([request, hook]: [string, Hook]) => {
    const shipped = sent[request];
    if (!shipped) throw new Error(`plugin ${name} hooks ${request}, which the engine does not send`);
    const { payload, error, many, stream } = readRequest(shipped.request);
    const watch = async ({ readInstances, deliver, files, log }: WatchHost) => {
      const controller = new AbortController();
      const { signal } = controller;
      const context = { keys: {}, needs: call({ readInstances }), files, meta: { read: () => undefined }, log, signal };
      const produced = hook(Schema.decodeUnknownSync(payload)(undefined), context);
      if (Predicate.isPromise(produced)) throw new Error(`plugin ${name}: hook ${request} with an async function*`);
      const events = produced[Symbol.asyncIterator]();
      const pump = async () => {
        for (let next = await events.next(); !next.done && !signal.aborted; next = await events.next()) {
          const { instance, event } = Schema.decodeUnknownSync(Events.successSchema.success)(next.value);
          const result = await deliver({ instance, events: [event] });
          if (Predicate.hasProperty(result, 'why')) log(String(result.why));
        }
      };
      const pumped = pump().catch((e: Error) => log(`${request} ended: ${e.message}`));
      return async () => {
        controller.abort();
        await Promise.all([events.return?.(), pumped]);
      };
    };
    if (stream) return { many, request, watch };
    const run = async ({ issue, ...input }: { issue: number }, { settings, write, files, meta, log, signal }: Host) => {
      const context = { keys: { [name]: settings }, needs: call({ issue, write }), files, meta, log, signal };
      try {
        await hook(Schema.decodeUnknownSync(payload)(input), context);
      } catch (thrown) {
        if (Schema.is(error)(thrown)) throw thrown;
        throw new Error(`${request} threw outside its error schema: ${String(thrown)}`, { cause: thrown });
      }
    };
    return { on: [shipped.hook, run] as const, many, request };
  };
  const given = hooks as Record.ReadonlyRecord<string, Hook | undefined>;
  const lowered = Array.map(Record.toEntries(Record.filter(given, Predicate.isNotUndefined)), lower);
  const handles = Array.flatMap(lowered, ({ many, request }) => (many ? [] : [request]));
  const settingsSchema = own[name];
  const watch = lowered.find(lowering => 'watch' in lowering)?.watch;
  return {
    name,
    ...(Schema.isSchema(settingsSchema) && { settingsSchema }),
    ...(claims.length > 0 && { claims }),
    on: Record.fromEntries(Array.flatMap(lowered, lowering => ('on' in lowering ? [lowering.on] : []))),
    ...(watch && { watch }),
    needs: Record.map(wanted, ({ request, ...rest }) => ({ ...rest, request: readRequest(request).name })),
    ...(handles.length > 0 && { handles }),
  };
};

export const ensureHandlers = (manifests: readonly Pick<PluginManifest, 'name' | 'needs' | 'handles'>[]) => {
  const handlers = [
    ...Array.map(Record.keys(handled), request => ({ request, by: 'the engine' })),
    ...Array.flatMap(manifests, m => Array.map(m.handles ?? [], request => ({ request, by: `plugin ${m.name}` }))),
  ];
  for (const { request, by } of handlers) {
    const other = handlers.find(h => h.request === request && h.by !== by);
    if (other) throw new Error(`${request} takes one handler, but ${other.by} and ${by} both handle it`);
  }
  for (const { name, needs = {} } of manifests)
    for (const { request, optional } of Record.values(needs))
      if (!optional && !handlers.some(h => h.request === request))
        throw new Error(`plugin ${name} needs ${request}, which neither a listed plugin nor the engine handles`);
};
