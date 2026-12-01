import { readFileUnder, writeFileUnder } from './read.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { tool as aiTool, jsonSchema, type JSONSchema7, type Tool, type ToolExecutionOptions } from 'ai';
import {
  Config,
  Effect,
  type Layer,
  Redacted,
  Result,
  Schema,
  SchemaIssue,
  SchemaRepresentation,
  Struct,
} from 'effect';
import type { Applied, Event, EventCall, Move, Issue, IssueStatus, Subject } from './event.ts';
import { type KeyClaim, type KeyLocation, keyLocations, makeKeyClaims, readPluginName } from './keys.ts';
import { JsonValue, isRecord, ownerPattern } from './meta.ts';
import { makePriceUsd, readPricesPath, type TokenCounts } from './prices.ts';
import { formatNeeds, type RequestHook, type RequestHost, makeHandler, makeWatch } from './define.ts';
import { makeDispatch, makeHandlers } from './dispatch.ts';
import type { Proposal } from './proposal.ts';
import type { Subjects } from './subjects.ts';
import { Handle, makeDockerArgs, makeProcessArgs, Placement, PluginDescription, startGroup } from './serve.ts';
import type { Run, Trace } from './types.ts';
import {
  type CheckLogin,
  Deliver,
  ReadCredential,
  ReadInstances,
  type Requests,
  RunCommand,
  type SessionResult,
} from './requests.ts';
import type { Rpc } from 'effect/rpc';
import { readCredential } from './command.ts';
import { type PageHost, ReadPageEvents, ReadRun, ReadRuns } from './page.ts';

export type PluginFiles = {
  dir: string;
  read: (path: string) => Promise<string | undefined>;
  write: (path: string, text: string) => Promise<void>;
};

export type PluginContext<S = undefined> = {
  readonly settings: S;
  readonly env: Readonly<Record<string, Redacted.Redacted>>;
  readonly files: PluginFiles;
  readonly log: (message: string) => void;
};

export type PluginHost = { data: string; env: Readonly<Record<string, string | undefined>>; prices?: string };

export const makePluginFiles = (data: string, name: string): PluginFiles => {
  const root = join(data, 'plugins', name);
  return {
    dir: root,
    read: path => readFileUnder(root, path),
    write: (path, text) => writeFileUnder(root, path, text),
  };
};

export const readPluginEnv = (names: readonly string[]) =>
  Config.all(
    names.map(name =>
      Config.String(name).pipe(
        Config.orElse(() => Config.String(`${name}_FILE`).pipe(Config.map(file => readFileSync(file, 'utf8')))),
        Config.withDefault('')
      )
    )
  ).pipe(Config.map(values => Object.fromEntries(names.flatMap((name, i) => (values[i] ? [[name, values[i]]] : [])))));

export const readDataDir = Config.String('AGENTGRAPH_DATA').pipe(Config.withDefault(join(homedir(), '.agentgraph')));

export const readPluginHost = (env: Record<string, readonly string[]>) =>
  Config.all({ data: readDataDir, env: readPluginEnv(Object.values(env).flat()), prices: readPricesPath });

export type ToolContext<S = undefined, K = undefined> = PluginContext<S> & {
  readonly key: K | undefined;
  readonly repo: string;
  readonly readFile: (ref: string) => Promise<{ bytes: Uint8Array; type: 'image/png' | 'image/jpeg' }>;
} & Pick<RequestHost, 'need'> &
  Pick<ToolExecutionOptions<unknown>, 'abortSignal'>;

export { issueStatuses } from './event.ts';
export { type RequestContext, definePlugin, makeHandler, optional } from './define.ts';
export { FindSubjects, ReadBase, ReadEvents, ReadSubject } from './subjects.ts';
export {
  CheckLogin,
  ReadInstances,
  readRequest,
  Refused,
  RunCommand,
  type PluginRequest,
  type Requests,
  Status,
} from './requests.ts';
export type { Event, EventCall, Move, Issue };

export type Syntax = {
  match: (event: Event, context: { workflows: readonly string[] }) => EventCall | undefined;
  format: (call: Pick<EventCall, 'verb'> & Partial<EventCall>) => string;
  gesture?: (verb: string, label?: string) => string | undefined;
  refuse?: (why: string, event: Event) => string | undefined;
};
export type Trigger<W = unknown> = {
  settingsSchema: Schema.Codec<W, unknown>;
  columns?: (settings: W) => string[] | undefined;
  match?: (event: Event, settings: W) => EventCall | undefined;
  move?: (event: Event, settings?: W) => Move | undefined;
};
export type WatchInstance = {
  name: string;
  repo: string;
  every: number;
  dir?: string;
  on: Record<string, Record<string, unknown>>;
  files: PluginFiles;
  readEvents: (since: string) => Promise<Event[]>;
};
export type WatchContext<S = undefined> = PluginContext<S> & {
  readonly signal?: AbortSignal;
  readInstances: () => Promise<WatchInstance[]>;
  deliver: NonNullable<RequestHost['deliver']>;
};
export type PluginWatch<S = undefined> = (context: WatchContext<S>) => Promise<() => Promise<void>>;
export { PageData, type PageHost, type PageView } from './page.ts';
export { sumHumanInteractions } from './results.ts';

type Written = { why: string } | Record<'ref' | 'base' | 'stat', string>;
export type CliHost = {
  instance: { data: string; dir: string; checkout: string; owner: string };
  layer: (trust?: readonly string[]) => Layer.Layer<Subjects>;
  format?: Syntax['format'];
  sync: () => Promise<void>;
  prepare: (nothing: string) => Promise<unknown>;
  drive: (issue: number, labels?: Record<string, string>) => Promise<void>;
  report: (issue: number, merged?: boolean, written?: Written) => Promise<void>;
  fail: (message: string, code?: number) => never;
};
type CliRun = (input: { args: string[]; flags: Record<string, string[] | undefined> }, host: CliHost) => Promise<void>;

export type RunnerHost = { data: string; image?: string; cache?: string; direct?: string[] };

type RunnerFactory<S, L = Layer.Layer<never, unknown>> = (context: PluginContext<S> & RunnerHost) => L;

export type AuthRequest = Pick<IncomingMessage, 'headers'> & { url: URL; form?: URLSearchParams };

export type AuthResult = typeof CheckLogin.successSchema.Type;

export const readPicks = (env: Readonly<Record<string, string | undefined>>) => ({
  'command.run': env.AGENTGRAPH_RUNNER || 'local',
  'login.check': env.AGENTGRAPH_AUTH || 'token',
});

export type StatusChange = { repo: string; from?: IssueStatus; to: IssueStatus };

export type ItemData = {
  readonly read: (owner?: string) => Promise<unknown>;
  readonly write: (value: unknown) => Promise<void>;
};

export type HookContext<S = undefined, K = undefined> = Omit<ToolContext<S, K>, 'readFile' | 'abortSignal'> &
  Omit<RequestHost, 'settings' | 'env' | 'repo' | 'files' | 'log' | 'meta' | 'write'> & {
    readonly meta: { readonly read: () => JsonValue | undefined };
    readonly data: ItemData;
    readonly write: (
      issue: number,
      proposal: Extract<Proposal, { kind: 'comment' | 'label' | 'react' | 'field' }>
    ) => Promise<Applied>;
  };

export const Patch = Schema.Struct({ meta: Schema.optionalKey(JsonValue) });
export type Patch = typeof Patch.Type;

type RunHook<I, S, K> = (
  input: I & { run: string },
  context: HookContext<S, K>
) => Patch | void | Promise<Patch | void>;

type HookMove = Move | ({ move: Move } & Pick<Extract<Trace, { hook: unknown }>['hook'], 'why' | 'usd'>) | undefined;

export type EventHook<S = undefined, K = undefined> = (
  input: {
    event: Event;
    issue: Pick<Issue, 'number' | 'labels' | 'author'>;
    run: Pick<Run, 'id' | 'workflow' | 'step' | 'status'>;
    move?: Move;
  },
  context: HookContext<S, K> & {
    readonly priceUsd: (model: string, tokens: Partial<TokenCounts>) => number | undefined;
  }
) => HookMove | Promise<HookMove>;

export type SessionHook<S = undefined, K = undefined> = (
  input: Rpc.Payload<Requests['session.checked']> & {
    run: Pick<Run, 'id' | 'subject' | 'workflow' | 'step' | 'status' | 'tries' | 'rounds' | 'waiting'>;
  },
  context: HookContext<S, K>
) => typeof SessionResult.Encoded | void | Promise<typeof SessionResult.Encoded | void>;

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

const advertise = (schema: Schema.Top) => {
  const representation = map(SchemaRepresentation.toRepresentation(schema.ast), narrow);
  const { schema: root, definitions } = SchemaRepresentation.toJsonSchemaDocument(
    representation as SchemaRepresentation.Document,
    { onExcessProperty: 'error' }
  );
  return Object.keys(definitions).length ? { ...root, $defs: definitions } : root;
};

export const tool = <A, I, S = undefined>(definition: {
  description: string;
  inputSchema: Schema.Codec<A, I>;
  execute: (input: A, context: ToolContext<S>) => unknown;
}): Tool<A, unknown, ToolContext<S>> => {
  const advertised = advertise(definition.inputSchema);
  return aiTool<A, unknown, ToolContext<S>>({
    description: definition.description,
    inputSchema: jsonSchema<A>(advertised as JSONSchema7, {
      validate: async value => {
        const decoded = Schema.decodeUnknownResult(definition.inputSchema, { onExcessProperty: 'error' })(value);
        return Result.isSuccess(decoded)
          ? { success: true, value: decoded.success }
          : { success: false, error: new Error(String(decoded.failure)) };
      },
    }),
    execute: (input, { context, abortSignal }) =>
      definition.execute(input, { ...context, ...(abortSignal && { abortSignal }) }),
  });
};

type PluginHooks<S, K> = {
  event?: EventHook<S, K>;
  status?: RunHook<StatusChange, S, K>;
  delivery?: RunHook<{ events: Event[] }, S, K>;
  end?: RunHook<Pick<Run, 'status'>, S, K>;
  session?: SessionHook<S, K>;
};

const hookKinds = ['event', 'status', 'delivery', 'end', 'session'] as const;

const fields = ['needs', 'runner', 'syntax', 'triggers', 'watch', 'key', 'claims', 'data'] as const;

export const makePlugin = <
  S = undefined,
  D = unknown,
  I = D,
  L extends Layer.Layer<never, unknown> = Layer.Layer<never, unknown>,
  W extends Record<string, unknown> = Record<string, unknown>,
  K = undefined,
>(
  definition: Omit<typeof PluginFile.Type, 'settingsSchema' | 'tools' | 'on' | 'page' | (typeof fields)[number]> & {
    key?: Schema.Codec<K, unknown>;
    claims?: readonly { at: KeyLocation | 'on'; key: string; schema: Schema.Top }[];
    data?: typeof PluginFile.Type.data;
    needs?: Parameters<typeof formatNeeds>[0];
    syntax?: Syntax;
    runner?: RunnerFactory<S, L>;
    page?: {
      title: string;
      schema: Schema.Codec<D, I>;
      read: (context: PluginContext<S> & PageHost) => Promise<D>;
      watch?: string[];
    };
    tools?: Record<string, Tool<Parameters<NonNullable<Tool['execute']>>[0], unknown, ToolContext<S, K>>>;
    on?: PluginHooks<S, K>;
    triggers?: { [K in keyof W]: Trigger<W[K]> };
    watch?: PluginWatch<S>;
  } & ([S] extends [undefined]
      ? { settingsSchema?: Schema.Codec<S, unknown> }
      : { settingsSchema: Schema.Codec<S, unknown> })
) => {
  const { needs, ...rest } = definition;
  return { ...rest, ...(needs && { needs: formatNeeds(needs) }) };
};

const Fn = <F>() => Schema.declare((value): value is F => typeof value === 'function');
const Codec = Schema.declare((value): value is Schema.Codec<unknown, unknown> => Schema.isSchema(value));

const onHook = Schema.optionalKey(Fn<RequestHook>());

const PluginFile = Schema.Struct({
  name: Schema.String.check(
    Schema.isPattern(ownerPattern),
    Schema.makeFilter(name => (name !== 'engine' && name !== 'run') || `${name} is reserved`)
  ),
  settingsSchema: Schema.optional(Codec),
  key: Schema.optional(Codec),
  claims: Schema.optional(
    Schema.Array(Schema.Struct({ at: Schema.Literals([...keyLocations, 'on']), key: Schema.String, schema: Codec }))
  ),
  tools: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.declare((value): value is Tool => isRecord(value))
    )
  ),
  on: Schema.optional(
    Schema.Struct({ event: onHook, status: onHook, delivery: onHook, end: onHook, session: onHook, events: onHook })
  ),
  page: Schema.optional(
    Schema.Struct({
      title: Schema.String,
      schema: Codec,
      read: Fn<(context: PluginContext<unknown> & PageHost) => Promise<unknown>>(),
      watch: Schema.optionalKey(Schema.Array(Schema.String)),
    })
  ),
  data: Schema.optional(
    Schema.Struct({
      schema: Codec,
      reads: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isPattern(ownerPattern)))),
    })
  ),
  env: Schema.optional(Schema.Array(Schema.String)),
  syntax: Schema.optional(
    Schema.Struct({
      match: Fn<Syntax['match']>(),
      format: Fn<Syntax['format']>(),
      gesture: Schema.optionalKey(Fn<NonNullable<Syntax['gesture']>>()),
      refuse: Schema.optionalKey(Fn<NonNullable<Syntax['refuse']>>()),
    })
  ),
  runner: Schema.optional(Fn<RunnerFactory<unknown>>()),
  watch: Schema.optional(Fn<PluginWatch<unknown>>()),
  triggers: Schema.optional(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]*$/)),
      Schema.Struct({
        settingsSchema: Codec,
        columns: Schema.optionalKey(Fn<NonNullable<Trigger['columns']>>()),
        match: Schema.optionalKey(Fn<NonNullable<Trigger['match']>>()),
        move: Schema.optionalKey(Fn<NonNullable<Trigger['move']>>()),
      })
    )
  ),
  needs: Schema.optional(PluginDescription.fields.needs),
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

const parseSettings = <T>(schema: Schema.Codec<T, unknown>, value: unknown, name: string): T => {
  const result = Schema.decodeUnknownResult(schema, { onExcessProperty: 'error' })(value);
  if (Result.isSuccess(result)) return result.success;
  throw new Error(
    SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue)
      .issues.map(issue => `${['plugins', name, ...(issue.path ?? [])].join('.')}: ${issue.message}`)
      .join('\n')
  );
};

const findModule = (key: string, dir: string) => {
  if (key.startsWith('./')) return resolve(dir, key);
  if (key.startsWith('npm:')) return createRequire(join(dir, 'settings.yaml')).resolve(key.slice(4));
  if (!ownerPattern.test(key)) throw new Error(`plugins.${key}: name a listed plugin, a ./path or an npm: package`);
  return undefined;
};

const findShipped = (name: string) => {
  const path = fileURLToPath(new URL(`./plugins/${name}${extname(import.meta.filename)}`, import.meta.url));
  return existsSync(path) ? path : undefined;
};

const isNamed = (value: unknown): value is { name: string } => isRecord(value) && typeof value.name === 'string';

const mark = Symbol.for('agentgraph.shipped');
const findDescription = (p: object): Placed['described'] => Object.getOwnPropertyDescriptor(p, mark)?.value?.();
type Placed = typeof Placement.Type & { described?: typeof PluginDescription.Type | undefined };
type HookRun = (input: unknown, context: HookContext<unknown, unknown>) => Promise<unknown>;
type WatchStart = (host: PluginHost & Pick<WatchContext, 'readInstances' | 'deliver'>) => Promise<() => Promise<void>>;

const openPage = ({ page }: RequestHost) => {
  if (!page) throw new Error('runs.read, run.read and events.read are open to pages only');
  return page;
};

const defaultPrices = () => Effect.runSync(Effect.orDie(readPricesPath));

export const readPlugins = async (
  list: readonly unknown[],
  settings?: Record<string, unknown>,
  {
    isReserved = () => false,
    picks = readPicks({}),
    dir = process.cwd(),
    launch = makeDockerArgs,
    stopMs = 3000,
  }: Partial<{
    isReserved: (name: string) => boolean;
    picks: Readonly<Record<string, string>>;
    dir: string;
    launch: Parameters<typeof startGroup>[1];
    stopMs: number;
  }> = {}
) => {
  const configured: Record<string, unknown> = {};
  const base = { data: Effect.runSync(Effect.orDie(readDataDir)), stopMs };
  const specs = new Map<string, Parameters<typeof startGroup>[0]>();
  const placed = new Map<string, string>();
  const listed = new Map(list.filter(isNamed).map(plugin => [plugin.name, plugin]));
  const place = (key: string, name: string, module: string, { container, group, described }: Placed) => {
    const at = group === undefined && container !== undefined ? `plugin ${name}` : `group ${group ?? 'shared'}`;
    const spec = specs.get(at) ?? { ...base, name: group ?? (container ? name : 'shared'), plugins: [], container };
    specs.set(at, spec);
    if (!isDeepStrictEqual(spec.container, container))
      throw new Error(`plugins.${key}.container: differs in group ${spec.name}; set the same on every plugin in it`);
    spec.plugins.push({ name, module, ...(described && { described }) });
  };
  for (const [key, value] of Object.entries(settings ?? {})) {
    const module = findModule(key, dir);
    const name = readPluginName(key);
    const placement = isRecord(value) ? Struct.pick(value, ['container', 'group']) : {};
    const parsed = parseSettings(Placement, placement, key);
    configured[name] = isRecord(value) ? Struct.omit(value, ['container', 'group']) : value;
    if (!module && parsed.container === undefined && parsed.group === undefined) continue;
    const described = module ? undefined : findDescription(listed.get(name) ?? {});
    if (placed.has(name)) throw new Error(`plugins.${key}: ${name} is also keyed by ${placed.get(name) || name}`);
    if (!module && !described)
      throw new Error(`plugins.${name}: ${name} is not listed as it ships; key it by its ./path or npm: package`);
    placed.set(name, module ? key : '');
    place(key, name, module ?? findShipped(key)!, { ...parsed, described });
  }
  for (const [name, plugin] of listed) {
    const module = !placed.has(name) && specs.get('group shared')?.container === undefined && findShipped(name);
    const described = module && findDescription(plugin);
    if (described) place(name, name, module, { described });
  }
  const groups = [...specs.values()].map(spec => startGroup(spec, spec.container ? launch : makeProcessArgs));
  const served = new Map((await Promise.all(groups)).flat().map(plugin => [plugin.name, plugin]));
  const loaded = [
    ...list.map(p => {
      const own = isNamed(p) && !placed.get(p.name) && served.get(p.name);
      return own ? { ...p, ...Struct.pick(own, ['on', 'handles']) } : p;
    }),
    ...[...placed].flatMap(([name, key]) => (key ? [served.get(name)] : [])),
  ];
  const tools: Record<string, { tool: Tool; plugin: string; context: (h: PluginHost) => PluginContext<unknown> }> = {};
  const hooks: ({ plugin: string } & Partial<Record<(typeof hookKinds)[number], HookRun>>)[] = [];
  const syntaxes: Syntax[] = [];
  const triggers: Record<string, Trigger & { plugin: string }> = {};
  const claims: KeyClaim[] = [];
  const data: Record<string, NonNullable<typeof PluginFile.Type.data>> = {};
  const watches: Record<string, WatchStart> = {};
  const runners: Record<string, (host: PluginHost & RunnerHost) => Layer.Layer<never, unknown>> = {};
  const offered: Record<string, string[]> = {};
  const verbs: Record<string, CliVerb> = {};
  const env: Record<string, readonly string[]> = {};
  const contexts: Record<string, (h: PluginHost) => PluginContext<unknown>> = {
    engine: h => ({ settings: undefined, env: {}, files: makePluginFiles(h.data, 'engine'), log: console.error }),
  };
  const handling: Parameters<typeof makeHandlers>[0][number][] = [
    {
      name: 'engine',
      handles: {
        ...makeHandler(ReadInstances, (_, { readInstances }) =>
          readInstances ? readInstances() : Promise.reject(new Error('instances.read is open to watches only'))
        ),
        ...makeHandler(Deliver, (delivery, { deliver }) =>
          deliver ? deliver(delivery) : Promise.reject(new Error('watch.deliver is open to watches only'))
        ),
        ...makeHandler(ReadRuns, (_, host) => openPage(host).readRuns()),
        ...makeHandler(ReadRun, ({ run }, host) => openPage(host).readRun(run)),
        ...makeHandler(ReadPageEvents, ({ since }, host) => openPage(host).readEvents(since)),
        ...makeHandler(ReadCredential, ({ reference }, host) =>
          readCredential(reference, host, table.handlers.get(RunCommand._tag)?.plugin)
        ),
      },
    },
  ];
  const openRequests = (
    plugin: string,
    h: PluginHost &
      Partial<Pick<WatchContext, 'readInstances' | 'deliver'> & Pick<RequestHost, 'repo' | 'tracker' | 'page'>>,
    signal = new AbortController().signal,
    subject?: Subject,
    operation = plugin === 'engine' ? randomUUID() : plugin
  ) =>
    makeDispatch(table, other => ({
      ...contexts[other]!(h),
      ...Struct.pick(h, ['readInstances', 'deliver', 'repo', 'tracker', 'page']),
      signal,
    }))(plugin, { caller: 'engine', subject, operation });
  const pages: Record<
    string,
    { title: string; watch?: readonly string[]; read: (host: PluginHost & PageHost) => Promise<unknown> }
  > = {};
  const plugins = loaded.map((definition, i) => {
    const decoded = Schema.decodeUnknownResult(PluginFile, { onExcessProperty: 'error' })(definition);
    if (Result.isFailure(decoded)) throw new Error(`plugins[${i}]: ${decoded.failure.message}`);
    return decoded.success;
  });
  for (const name of Object.keys(configured))
    if (!plugins.some(plugin => plugin.name === name)) throw new Error(`plugins.${name}: unknown plugin`);
  for (const plugin of plugins) {
    const { name } = plugin;
    if (Object.hasOwn(env, name)) throw new Error(`plugin ${name} is listed twice`);
    const value = configured[name];
    const placed = plugin.claims?.some(c => c.at === 'settings' && c.key === name);
    if (!(plugin.settingsSchema ?? plugin.key ?? placed) && JSON.stringify(value ?? {}) !== '{}')
      throw new Error(`plugins.${name}: plugin has no settingsSchema`);
    const decoded = settings && plugin.settingsSchema && parseSettings(plugin.settingsSchema, value ?? {}, name);
    const { runner, page, watch = plugin.on?.events && makeWatch(plugin.on.events as RequestHook) } = plugin;
    env[name] = plugin.env ?? [];
    const context = (h: PluginHost): PluginContext<unknown> => ({
      settings: decoded,
      env: Object.fromEntries(
        env[name]!.flatMap(variable => (h.env[variable] ? [[variable, Redacted.make(h.env[variable])]] : []))
      ),
      files: makePluginFiles(h.data, name),
      log: message => console.error(`${name}: ${message}`),
    });
    const readKey = (key: unknown) =>
      plugin.key && key !== undefined ? Schema.decodeUnknownSync(plugin.key)(key) : key;
    if (plugin.syntax) syntaxes.push(plugin.syntax);
    const own = plugin.key
      ? (['settings', 'workflow', 'step'] as const).map(at => ({ at, key: name, schema: plugin.key! }))
      : [];
    const listed = [...own, ...(plugin.claims ?? [])];
    claims.push(...listed.flatMap(c => (c.at === 'on' ? [] : [{ ...c, at: c.at, plugin: name }])));
    if (plugin.data) data[name] = plugin.data;
    for (const [verb, cli] of Object.entries(plugin.cli ?? {})) {
      if (Object.hasOwn(verbs, verb)) throw new Error(`plugin ${name}: verb ${verb} is listed twice`);
      verbs[verb] = cli;
    }
    const placedTriggers = listed.flatMap(c =>
      c.at === 'on' ? [[c.key, { settingsSchema: c.schema } as Trigger] as const] : []
    );
    for (const [key, trigger] of [...Object.entries(plugin.triggers ?? {}), ...placedTriggers]) {
      const known = triggers[key];
      if (known && !(['settingsSchema', 'columns', 'match', 'move'] as const).every(k => known[k] === trigger[k]))
        throw new Error(`plugin ${name}: trigger ${key} already defined in plugin ${known.plugin}`);
      triggers[key] ??= { ...trigger, plugin: name };
    }
    if (watch)
      watches[name] = async h => {
        const controller = new AbortController();
        const stopped = await watch({ ...h, ...openRequests(name, h, controller.signal) });
        return async () => (controller.abort(), stopped());
      };
    if (runner) runners[name] = h => runner({ ...h, ...context(h) });
    contexts[name] = context;
    const on = plugin.on ?? {};
    const wrap = (run: RequestHook) => (input: unknown, c: HookContext<unknown, unknown> & { prices?: string }) =>
      run(input, { ...c, key: readKey(c.key), priceUsd: makePriceUsd(c.prices ?? defaultPrices()) } as RequestHost);
    const hooked = hookKinds.flatMap(kind => (on[kind] ? [[kind, wrap(on[kind])]] : []));
    if (hooked.length > 0) hooks.push({ plugin: name, ...Object.fromEntries(hooked) });
    const handles = plugin.handles ?? {};
    for (const request of Object.keys(handles)) if (Object.hasOwn(picks, request)) (offered[request] ??= []).push(name);
    handling.push({
      name,
      needs: plugin.needs ?? {},
      handles: Object.fromEntries(
        Object.entries(handles).filter(([request]) => !Object.hasOwn(picks, request) || picks[request] === name)
      ),
    });
    if (page)
      pages[name] = {
        title: page.title,
        ...(page.watch && { watch: page.watch }),
        read: async h =>
          Schema.encodeUnknownSync(page.schema)(await page.read({ ...h, ...openRequests(name, { ...h, page: h }) })),
      };
    for (const [tool, served] of Object.entries(plugin.tools ?? {})) {
      if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(tool)) throw new Error(`plugin ${name}: invalid tool name ${tool}`);
      if (isReserved(tool)) throw new Error(`plugin ${name}: tool ${tool} is a harness built-in`);
      if (Object.hasOwn(tools, tool))
        throw new Error(`plugin ${name}: tool ${tool} already defined in plugin ${tools[tool]!.plugin}`);
      const execute = served.execute!;
      const decodeKey = ({ context: c }: ToolExecutionOptions<unknown>) => ({
        ...(c as ToolContext),
        key: readKey((c as ToolContext).key),
      });
      tools[tool] = {
        tool: { ...served, execute: (input, options) => execute(input, { ...options, context: decodeKey(options) }) },
        plugin: name,
        context,
      };
    }
  }
  const table = makeHandlers(handling);
  return {
    ...table,
    contexts,
    tools,
    pages,
    hooks,
    syntaxes,
    triggers,
    keys: makeKeyClaims(claims),
    data,
    watches,
    runners,
    offered,
    verbs,
    openRequests,
    env,
  };
};
