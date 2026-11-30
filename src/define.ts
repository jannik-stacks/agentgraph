import { Predicate, type Redacted, Record, Result, Schema, Struct } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { Applied } from './event.ts';
import type { KeyLocation } from './keys.ts';
import type { FieldProposal } from './proposal.ts';
import { type Binding, runCodec, readRequest, type Request, type Requests, sent } from './requests.ts';

type Need = Request | { request: Request; optional: true };
type Key = Schema.Top | { at: readonly ('settings' | 'workflow' | 'step')[]; schema: Schema.Codec<unknown, unknown> };
type Call<R> = (payload: Rpc.Payload<R>) => Promise<Rpc.Success<R>>;

export type Context<K, N> = Binding & {
  keys: { [P in keyof K]: K[P] extends { schema: Schema.Top } ? K[P]['schema']['Type'] : Schema.Schema.Type<K[P]> };
  needs: { [P in keyof N]: N[P] extends { request: infer R; optional: true } ? Call<R> | undefined : Call<N[P]> };
  files: { dir: string };
  meta: { read(): unknown };
  log(line: string): void;
  signal: AbortSignal;
};

type Contracts<H extends readonly Request[]> = { [R in H[number] as R['_tag']]: R };
type Hooks<C, T> = { [R in keyof T]?: (payload: Rpc.Payload<T[R]>, context: C) => Promise<Rpc.Success<T[R]>> };
type AuthorHook = (payload: unknown, context: Context<unknown, unknown>) => Promise<unknown>;

export type Host = Omit<Context<unknown, unknown>, 'keys' | 'needs'> & {
  settings: unknown;
  key: unknown;
  claim: (at: KeyLocation, name: string, key: string, step?: string) => Promise<unknown>;
  env: Readonly<Record<string, Redacted.Redacted>>;
  repo: string;
  handled: readonly string[];
  need: (request: string, payload: unknown, schema?: Request) => Promise<unknown>;
  write: (issue: number, proposal: typeof FieldProposal.Type) => Promise<typeof Applied.Type>;
};
export type Hook = (payload: unknown, host: Host) => Promise<unknown>;

export const optional = <R extends Request>(request: R) => ({ request, optional: true as const });

const runHook = <R extends Request, C>(
  request: R,
  open: (host: Host) => C | Promise<C>,
  run: (payload: Rpc.Payload<R>, context: C) => Promise<unknown>
): Hook => {
  const { name, payload, success, error } = readRequest(request);
  return async (input, host) => {
    const decoded = runCodec(name, 'payload', payload, 'decode', input) as Rpc.Payload<R>;
    const result = await run(decoded, await open(host)).catch((thrown: unknown) => {
      if (Schema.is(error)(thrown)) throw thrown;
      throw new Error(`${name} threw outside its error schema: ${String(thrown)}`, { cause: thrown });
    });
    return runCodec(name, 'result', success, 'encode', result);
  };
};

export const makeHandler = <R extends Request>(
  request: R,
  run: (payload: Rpc.Payload<R>, host: Host) => Promise<Rpc.Success<R>>
) => {
  const { name, digest } = readRequest(request);
  return { hooks: { [name]: runHook(request, host => host, run) }, handles: { [name]: digest } };
};

export const definePlugin = <
  K extends Record.ReadonlyRecord<string, Key>,
  N extends Record.ReadonlyRecord<string, Need>,
  H extends readonly Request[] = [],
>(plugin: {
  name: string;
  keys?: K;
  needs?: N;
  handles?: H;
  hooks?: Hooks<Context<K, N>, Requests & Contracts<H>>;
}) => {
  const { name, keys = {}, needs = {}, handles = [], hooks = {} } = plugin;
  const own: Record.ReadonlyRecord<string, Key> = keys;
  for (const [key, value] of Record.toEntries(own))
    if (key !== name && (Schema.isSchema(value) || value.at.some(at => at !== 'settings')))
      throw new Error(`plugin ${name}: key ${key} can sit in settings only; the key ${name} can sit anywhere`);
  const readKey = async (key: string, value: Key, host: Host) =>
    Schema.isSchema(value)
      ? host.settings
      : Schema.decodeUnknownSync(value.schema)((key === name ? host.key : await host.claim('settings', '', key)) ?? {});
  const listed: Record.ReadonlyRecord<string, Need> = needs;
  const wanted = Record.map(listed, need => ('optional' in need ? need : { request: need }));
  const open = async (host: Host) => ({
    ...Struct.pick(host, ['caller', 'subject', 'operation', 'files', 'meta', 'log', 'signal']),
    keys: Record.fromEntries(
      await Promise.all(Record.collect(own, async (key, value) => [key, await readKey(key, value, host)] as const))
    ),
    needs: Record.map(wanted, ({ request }) => {
      const requested = readRequest(request).name;
      return host.handled.includes(requested) ? (value: unknown) => host.need(requested, value, request) : undefined;
    }),
  });
  const contracts = new Map(handles.map(request => [readRequest(request).name, request]));
  const given = Record.filter(hooks as Record.ReadonlyRecord<string, AuthorHook | undefined>, Predicate.isNotUndefined);
  const [handled, sends] = Record.partition(given, (hook, request) => {
    const shipped = Object.hasOwn(sent, request) ? sent[request]!.request : undefined;
    const contract = shipped ?? contracts.get(request);
    if (!contract) throw new Error(`plugin ${name} hooks ${request}; list its request in handles`);
    return (shipped ? Result.fail : Result.succeed)(runHook(contract, open, hook));
  });
  const claims = Record.collect(own, (key, value) =>
    Schema.isSchema(value) ? [] : value.at.map(at => ({ at, key, schema: value.schema }))
  ).flat();
  return {
    name,
    ...(Schema.isSchema(own[name]) && { settingsSchema: own[name] }),
    ...(claims.length > 0 && { claims }),
    ...(!Record.isEmptyRecord(sends) && { on: Record.mapKeys(sends, request => sent[request]!.hook) }),
    needs: Record.map(wanted, ({ request, ...rest }) => {
      const { name: requested, digest } = readRequest(request);
      return { ...rest, request: requested, digest };
    }),
    ...(!Record.isEmptyRecord(handled) && {
      hooks: handled,
      handles: Record.map(handled, (_, request) => readRequest(contracts.get(request)!).digest),
    }),
  };
};
