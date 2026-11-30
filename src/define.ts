import { Predicate, type Redacted, Record, Result, Schema, Struct } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { Applied } from './event.ts';
import type { FieldProposal } from './proposal.ts';
import { type Binding, runCodec, readRequest, type Request, type Requests, sent } from './requests.ts';

type Need = Request | { request: Request; optional: true };
type Call<R> = (payload: Rpc.Payload<R>) => Promise<Rpc.Success<R>>;

export type Context<K, N> = Binding & {
  keys: { [P in keyof K]: K[P] extends Schema.Top ? K[P]['Type'] : never };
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
  env: Readonly<Record<string, Redacted.Redacted>>;
  repo: string;
  handled: readonly string[];
  need: (request: string, payload: unknown, schema?: Request) => Promise<unknown>;
  write: (issue: number, proposal: typeof FieldProposal.Type) => Promise<typeof Applied.Type>;
};
export type Hook = (payload: unknown, host: Host) => Promise<unknown>;

export const optional = <R extends Request>(request: R) => ({ request, optional: true as const });

const runHook = <R extends Request>(
  request: R,
  run: (payload: Rpc.Payload<R>, host: Host) => Promise<unknown>
): Hook => {
  const { name, payload, success, error } = readRequest(request);
  return async (input, host) => {
    const decoded = runCodec(name, 'payload', payload, 'decode', input) as Rpc.Payload<R>;
    const result = await run(decoded, host).catch((thrown: unknown) => {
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
  return { hooks: { [name]: runHook(request, run) }, handles: { [name]: digest } };
};

export const definePlugin = <
  K extends Record.ReadonlyRecord<string, Schema.Top>,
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
  const own: Record.ReadonlyRecord<string, Schema.Top> = keys;
  const other = Record.keys(own).find(key => key !== name);
  if (other !== undefined) throw new Error(`plugin ${name}: key ${other} needs a place; only the key ${name} has one`);
  const listed: Record.ReadonlyRecord<string, Need> = needs;
  const wanted = Record.map(listed, need => ('optional' in need ? need : { request: need }));
  const open = ({ settings, handled, need, ...host }: Host) => ({
    ...Struct.pick(host, ['caller', 'subject', 'operation', 'files', 'meta', 'log', 'signal']),
    keys: { [name]: settings },
    needs: Record.map(wanted, ({ request }) => {
      const requested = readRequest(request).name;
      return handled.includes(requested) ? (value: unknown) => need(requested, value, request) : undefined;
    }),
  });
  const contracts = new Map(handles.map(request => [readRequest(request).name, request]));
  const given = Record.filter(hooks as Record.ReadonlyRecord<string, AuthorHook | undefined>, Predicate.isNotUndefined);
  const [handled, sends] = Record.partition(given, (hook, request) => {
    const shipped = Object.hasOwn(sent, request) ? sent[request]!.request : undefined;
    const contract = shipped ?? contracts.get(request);
    if (!contract) throw new Error(`plugin ${name} hooks ${request}; list its request in handles`);
    return (shipped ? Result.fail : Result.succeed)(runHook(contract, (payload, host) => hook(payload, open(host))));
  });
  return {
    name,
    ...(Object.hasOwn(own, name) && { settingsSchema: own[name] }),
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
