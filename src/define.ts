import { Array, Predicate, Record, Schema } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { PluginManifest } from './remote-plugin.ts';
import { type HandlerHost, handled, readRequest, type Request, type Requests, sent } from './requests.ts';

type Need = Request | { request: Request; optional: true };
type Call<R> = (payload: Rpc.Payload<R>) => Promise<Rpc.Success<R>>;

export type Context<K, N> = {
  keys: { [P in keyof K]: K[P] extends Schema.Top ? K[P]['Type'] : never };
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
type Host = Omit<Context<unknown, unknown>, 'keys' | 'needs'> & Pick<HandlerHost, 'write'> & { settings: unknown };

export const optional = <R extends Request>(request: R) => ({ request, optional: true as const });

export const definePlugin = <
  K extends Record.ReadonlyRecord<string, Schema.Top>,
  N extends Record.ReadonlyRecord<string, Need>,
>(plugin: {
  name: string;
  keys?: K;
  needs?: N;
  hooks?: Hooks<Context<K, N>>;
}) => {
  const { name, keys = {}, needs = {}, hooks = {} } = plugin;
  const own: Record.ReadonlyRecord<string, Schema.Top> = keys;
  const other = Record.keys(own).find(key => key !== name);
  if (other !== undefined) throw new Error(`plugin ${name}: key ${other} needs a place; only the key ${name} has one`);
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
    const { payload, error, many } = readRequest(shipped.request);
    const run = async ({ issue, ...input }: { issue: number }, { settings, write, files, meta, log, signal }: Host) => {
      const context = { keys: { [name]: settings }, needs: call({ issue, write }), files, meta, log, signal };
      try {
        await hook(Schema.decodeUnknownSync(payload)(input), context);
      } catch (thrown) {
        if (Schema.is(error)(thrown)) throw thrown;
        throw new Error(`${request} threw outside its error schema: ${String(thrown)}`, { cause: thrown });
      }
    };
    return { hook: shipped.hook, run, many, request };
  };
  const given = hooks as Record.ReadonlyRecord<string, Hook | undefined>;
  const lowered = Array.map(Record.toEntries(Record.filter(given, Predicate.isNotUndefined)), lower);
  const handles = Array.flatMap(lowered, ({ many, request }) => (many ? [] : [request]));
  return {
    name,
    ...(own[name] && { settingsSchema: own[name] }),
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
