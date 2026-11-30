import { Array, Predicate, Record, Schema } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { PluginManifest } from './remote-plugin.ts';
import { type HandlerHost, handled, readRequest, type Request, type Requests, sent } from './requests.ts';

type Need = Request | { request: Request; optional: true };
type Key = Schema.Top | { at: readonly ('settings' | 'workflow' | 'step')[]; schema: Schema.Codec<unknown, unknown> };
type Call<R> = (payload: Rpc.Payload<R>) => Promise<Rpc.Success<R>>;

export type Context<K, N> = {
  keys: { [P in keyof K]: K[P] extends { schema: Schema.Top } ? K[P]['schema']['Type'] : Schema.Schema.Type<K[P]> };
  needs: { [P in keyof N]: N[P] extends { request: infer R; optional: true } ? Call<R> | undefined : Call<N[P]> };
  files: { dir: string };
  meta: { read(): unknown };
  log(line: string): void;
  signal: AbortSignal;
};

type Hooks<C> = {
  [R in keyof Requests]?: (payload: Rpc.Payload<Requests[R]>, context: C) => Promise<Rpc.Success<Requests[R]>>;
};
type Hook = (payload: unknown, context: Context<unknown, unknown>) => Promise<unknown>;
type Host = Omit<Context<unknown, unknown>, 'keys' | 'needs'> &
  Pick<HandlerHost, 'write'> &
  Record.ReadonlyRecord<'settings' | 'key', unknown> & {
    claim(at: 'settings', name: '', key: string): Promise<unknown>;
  };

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
  for (const [key, value] of Record.toEntries(own))
    if (key !== name && (Schema.isSchema(value) || value.at.some(at => at !== 'settings')))
      throw new Error(`plugin ${name}: key ${key} can sit in settings only; the key ${name} can sit anywhere`);
  const readKey = async (key: string, value: Key, host: Pick<Host, 'settings' | 'key' | 'claim'>) =>
    Schema.isSchema(value)
      ? host.settings
      : Schema.decodeUnknownSync(value.schema)((key === name ? host.key : await host.claim('settings', '', key)) ?? {});
  const listed: Record.ReadonlyRecord<string, Need> = needs;
  const wanted = Record.map(listed, need => ('optional' in need ? need : { request: need }));
  const call = (host: HandlerHost) =>
    Record.map(wanted, ({ request }) => {
      const { name: requested, payload } = readRequest(request);
      const handle = handled[requested];
      return handle && ((value: unknown) => handle(Schema.encodeUnknownSync(payload)(value), host));
    });
  const lower = ([request, hook]: [string, Hook]) => {
    const shipped = sent[request];
    if (!shipped) throw new Error(`plugin ${name} hooks ${request}, which the engine does not send`);
    const { payload, success, error, many } = readRequest(shipped.request);
    const run = async ({ issue, ...input }: { issue: number }, { write, files, meta, log, signal, ...host }: Host) => {
      const keys = Record.fromEntries(
        await Promise.all(Record.collect(own, async (key, value) => [key, await readKey(key, value, host)] as const))
      );
      const context = { keys, needs: call({ issue, write }), files, meta, log, signal };
      const decoded = Schema.decodeUnknownSync(payload)(input);
      try {
        return Schema.encodeUnknownSync(success)(await hook(decoded, context));
      } catch (thrown) {
        if (Schema.is(error)(thrown)) throw thrown;
        throw new Error(`${request} threw outside its error schema: ${String(thrown)}`, { cause: thrown });
      }
    };
    return { hook: shipped.hook, run, many, request };
  };
  const given = hooks as Record.ReadonlyRecord<string, Hook | undefined>;
  const lowered = Array.map(Record.toEntries(Record.filter(given, Predicate.isNotUndefined)), lower);
  const claims = Array.flatMap(Record.toEntries(own), ([key, value]) =>
    Schema.isSchema(value) ? [] : Array.map(value.at, at => ({ ...value, at, key }))
  );
  const handles = Array.flatMap(lowered, ({ many, request }) => (many ? [] : [request]));
  return {
    name,
    ...(Schema.isSchema(own[name]) && { settingsSchema: own[name] }),
    ...(claims.length > 0 && { claims }),
    on: Record.fromEntries(Array.map(lowered, ({ hook, run }) => [hook, run])),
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
