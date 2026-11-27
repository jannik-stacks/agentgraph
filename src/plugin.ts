import { readFileUnder, writeFileUnder } from './read.ts';
import { readFileSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tool as aiTool, asSchema, jsonSchema, type JSONSchema7, type Tool, type ToolExecutionOptions } from 'ai';
import { Config, Effect, type Layer, Redacted, Result, Schema, SchemaIssue, SchemaRepresentation } from 'effect';
import type { Applied, Event, EventCall, Move, Issue, IssueStatus } from './event.ts';
import { type KeyClaim, type KeyLocation, makeKeyClaims } from './keys.ts';
import { JsonValue, ownerPattern } from './meta.ts';
import { readPricesPath, type TokenCounts } from './prices.ts';
import type { Proposal } from './proposal.ts';
import { makeService, PluginManifest, type ServedEntry } from './remote-plugin.ts';
import type { InstanceHosts, Run, Trace } from './types.ts';
import { Watch } from './result.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    const local = {
      '@jannik-stacks/agi/plugins': 'plugin',
      '@jannik-stacks/agi/trackers': 'trackers',
      '@jannik-stacks/agi/runners': 'runners',
    }[specifier];
    if (local)
      return { url: new URL(`./${local}${extname(import.meta.filename)}`, import.meta.url).href, shortCircuit: true };
    if (['effect', 'ai', 'jose'].some(name => specifier === name || specifier.startsWith(`${name}/`))) {
      if (context.conditions.includes('require')) return { url: import.meta.resolve(specifier), shortCircuit: true };
      return nextResolve(specifier, { ...context, parentURL: import.meta.url });
    }
    return nextResolve(specifier, context);
  },
});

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
  readonly tracker: {
    readonly searchIssues: (
      query: string,
      options?: { state?: Exclude<Issue['state'], 'merged'> | 'all'; limit?: number }
    ) => Promise<Issue[]>;
  };
} & Pick<ToolExecutionOptions<unknown>, 'abortSignal'>;

export { issueStatuses } from './event.ts';
export type { Event, EventCall, Move, Issue };

export type Syntax = {
  match: (event: Event, context: { workflows: readonly string[] }) => EventCall | undefined;
  format: (call: Pick<EventCall, 'verb'> & Partial<EventCall>) => string;
  refuse?: (why: string) => string | undefined;
};
export type Trigger<W = unknown> = {
  settingsSchema: Schema.Codec<W, unknown>;
  columns?: (settings: W) => string[] | undefined;
  match?: (event: Event, settings: W) => EventCall | undefined;
};
export type WatchInstance = {
  name: string;
  repo: string;
  every: number;
  dir?: string;
  files: PluginFiles;
  readEvents: (since: string) => Promise<Event[]>;
};
export type WatchContext<S = undefined> = PluginContext<S> & {
  readInstances: () => WatchInstance[];
  deliver: (delivery: {
    instance: string;
    events: readonly Event[];
    sweep?: true;
  }) => Promise<{ added: number; dropped: number } | { why: string }>;
};
export type WatchMember<S = undefined> = (context: WatchContext<S>) => Promise<() => Promise<void>>;
export type { InstanceHost, InstanceHosts } from './types.ts';
export { sumHumanInteractions } from './results.ts';

export type TrackerHost = { repo: string; studio: string; dir?: string };

type TrackerMember<S, T = unknown> = (context: PluginContext<S> & TrackerHost) => T;

export type RunnerHost = { data: string; image?: string; cache?: string; direct?: string[] };

type RunnerMember<S, L = Layer.Layer<never, unknown>> = (context: PluginContext<S> & RunnerHost) => L;

export type AuthRequest = Pick<IncomingMessage, 'headers'> & { url: URL; form?: URLSearchParams };

export type AuthResult =
  | { kind: 'user'; user: string }
  | { kind: 'login'; url: string }
  | { kind: 'refuse'; why: string };

type AuthMember<S> = (context: PluginContext<S>) => (request: AuthRequest) => AuthResult | Promise<AuthResult>;

export type StatusChange = { issue: number; repo: string; from?: IssueStatus; to: IssueStatus };

export type ItemData = {
  readonly read: (owner?: string) => Promise<unknown>;
  readonly write: (value: unknown) => Promise<void>;
};

export type HookContext<S = undefined, K = undefined> = Omit<ToolContext<S, K>, 'readFile' | 'abortSignal'> & {
  readonly meta: { readonly read: () => JsonValue | undefined };
  readonly signal: AbortSignal;
  readonly data: ItemData;
  readonly claim: (at: KeyLocation, name: string, key: string, step?: string) => Promise<unknown>;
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
  input: {
    run: Pick<Run, 'id' | 'workflow' | 'step' | 'status' | 'tries' | 'rounds' | 'waiting'>;
    issue?: Pick<Issue, 'number' | 'labels'> & { events: readonly Event[] };
    spend: { usd: number; unpriced?: string };
    minutes: number;
    stop?: 'timeout';
  },
  context: HookContext<S, K>
) => typeof SessionResult.Encoded | void | Promise<typeof SessionResult.Encoded | void>;
export const SessionResult = Schema.UndefinedOr(
  Schema.Struct({
    ...Patch.fields,
    call: Schema.optionalKey(
      Schema.Struct({
        verb: Schema.Literals(['wait', 'stop', 'cancel']),
        input: Schema.Struct({ why: Schema.NonEmptyString }),
      })
    ),
    minutes: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
    costNote: Schema.optionalKey(Schema.String),
    watch: Schema.optionalKey(Watch),
  })
);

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
  delivery?: RunHook<{ issue: number; events: Event[] }, S, K>;
  end?: RunHook<Pick<Run, 'issue' | 'status'>, S, K>;
  session?: SessionHook<S, K>;
};

const members = [
  'studio',
  'tracker',
  'runner',
  'auth',
  'syntax',
  'triggers',
  'watch',
  'key',
  'claims',
  'data',
] as const;

export const makePlugin = <
  S = undefined,
  D = unknown,
  I = D,
  T = unknown,
  H = InstanceHosts,
  L extends Layer.Layer<never, unknown> = Layer.Layer<never, unknown>,
  W extends Record<string, unknown> = Record<string, unknown>,
  K = undefined,
>(
  definition: Omit<
    typeof PluginFile.Type,
    'settingsSchema' | 'manifest' | 'tools' | 'on' | (typeof members)[number]
  > & {
    key?: Schema.Codec<K, unknown>;
    claims?: readonly { at: KeyLocation; key: string; schema: Schema.Top }[];
    data?: typeof PluginFile.Type.data;
    tracker?: TrackerMember<S, T>;
    syntax?: Syntax;
    runner?: RunnerMember<S, L>;
    auth?: AuthMember<S>;
    studio?: Omit<typeof StudioPage.Type, 'dataSchema' | 'read' | 'watch'> & {
      dataSchema: Schema.Codec<D, I>;
      read: (settings: S, hosts: H) => Effect.Effect<D, unknown>;
      watch?: (settings: S, hosts: H) => readonly string[];
    };
    tools?: Record<string, Tool<Parameters<NonNullable<Tool['execute']>>[0], unknown, ToolContext<S, K>>>;
    on?: PluginHooks<S, K>;
    triggers?: { [K in keyof W]: Trigger<W[K]> };
    watch?: WatchMember<S>;
  } & ([S] extends [undefined]
      ? { settingsSchema?: Schema.Codec<S, unknown> }
      : { settingsSchema: Schema.Codec<S, unknown> })
) => ({ ...definition, tools: definition.tools ?? {} });

export const makeRemotePlugin = (entry: ServedEntry) => {
  const { manifest, settingsSchema, triggers, data, call } = makeService(entry);
  return {
    name: manifest.name,
    manifest,
    env: manifest.env,
    ...(settingsSchema && { settingsSchema }),
    triggers,
    ...(data && { data }),
    tools: Object.fromEntries(
      Object.entries(manifest.tools).map(([key, { description, inputSchema }]) => [
        key,
        aiTool<unknown, unknown, ToolContext<unknown, unknown>>({
          description,
          inputSchema: jsonSchema(inputSchema as JSONSchema7, { validate: async value => ({ success: true, value }) }),
          execute: (input, { context, abortSignal }) =>
            call(`tools/${key}`, context, { input, key: context.key }, abortSignal),
        }),
      ])
    ),
    on: Object.fromEntries(
      manifest.hooks.map(kind => [
        kind,
        (input: unknown, context: HookContext<unknown, unknown>) =>
          call(`hooks/${kind}`, context, { input, meta: context.meta.read(), key: context.key }, context.signal),
      ])
    ),
  };
};

const Fn = <F>() => Schema.declare((value): value is F => typeof value === 'function');
const Codec = Schema.declare((value): value is Schema.Codec<unknown, unknown> => Schema.isSchema(value));

const StudioPage = Schema.Struct({
  title: Schema.Trimmed.check(Schema.isNonEmpty()),
  page: Schema.URL.check(Schema.makeFilter(url => url.protocol === 'file:' && url.pathname.endsWith('.tsx'))),
  dataSchema: Codec,
  read: Fn<(settings: unknown, hosts: unknown) => Effect.Effect<unknown, unknown>>(),
  watch: Schema.optional(Fn<(settings: unknown, hosts: unknown) => readonly string[]>()),
});

const PluginFile = Schema.Struct({
  name: Schema.String.check(
    Schema.isPattern(ownerPattern),
    Schema.makeFilter(name => (name !== 'engine' && name !== 'run') || `${name} is reserved`)
  ),
  settingsSchema: Schema.optional(Codec),
  manifest: Schema.optional(PluginManifest),
  data: Schema.optional(
    Schema.Struct({
      schema: Codec,
      reads: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isPattern(ownerPattern)))),
    })
  ),
  studio: Schema.optional(StudioPage),
  tracker: Schema.optional(Fn<TrackerMember<unknown>>()),
  env: Schema.optional(Schema.Array(Schema.String)),
  syntax: Schema.optional(
    Schema.Struct({
      match: Fn<Syntax['match']>(),
      format: Fn<Syntax['format']>(),
      refuse: Schema.optionalKey(Fn<NonNullable<Syntax['refuse']>>()),
    })
  ),
  runner: Schema.optional(Fn<RunnerMember<unknown>>()),
  auth: Schema.optional(Fn<AuthMember<unknown>>()),
  watch: Schema.optional(Fn<WatchMember<unknown>>()),
  triggers: Schema.optional(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]*$/)),
      Schema.Struct({
        settingsSchema: Codec,
        columns: Schema.optionalKey(Fn<NonNullable<Trigger['columns']>>()),
        match: Schema.optionalKey(Fn<NonNullable<Trigger['match']>>()),
      })
    )
  ),
  on: Schema.optional(
    Schema.Struct({
      event: Schema.optional(Fn<NonNullable<PluginHooks<unknown, unknown>['event']>>()),
      status: Schema.optional(Fn<NonNullable<PluginHooks<unknown, unknown>['status']>>()),
      delivery: Schema.optional(Fn<NonNullable<PluginHooks<unknown, unknown>['delivery']>>()),
      end: Schema.optional(Fn<NonNullable<PluginHooks<unknown, unknown>['end']>>()),
      session: Schema.optional(Fn<NonNullable<PluginHooks<unknown, unknown>['session']>>()),
    })
  ),
  tools: Schema.Record(
    Schema.String,
    Schema.declare(
      (value): value is Tool =>
        typeof value === 'object' &&
        value !== null &&
        'execute' in value &&
        typeof value.execute === 'function' &&
        'inputSchema' in value &&
        'description' in value &&
        typeof value.description === 'string'
    )
  ).pipe(Schema.withDecodingDefaultType(Effect.succeed({}))),
});

export const parseSettings = (schema: Schema.Codec<unknown, unknown>, value: unknown, name: string) => {
  const result = Schema.decodeUnknownResult(schema, { onExcessProperty: 'error' })(value);
  if (Result.isSuccess(result)) return result.success;
  throw new Error(
    SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue)
      .issues.map(issue => `${['plugins', name, ...(issue.path ?? [])].join('.')}: ${issue.message}`)
      .join('\n')
  );
};

export const readPlugins = async (
  list: readonly unknown[],
  settings?: Record<string, unknown>,
  isReserved: (name: string) => boolean = () => false
) => {
  const tools: Record<string, { tool: Tool; plugin: string; context: (host: PluginHost) => PluginContext<unknown> }> =
    {};
  const hooks: ({
    plugin: string;
    context: (host: PluginHost) => PluginContext<unknown>;
  } & NonNullable<typeof PluginFile.Type.on>)[] = [];
  const trackers: Record<string, (host: PluginHost & TrackerHost) => unknown> = {};
  const syntaxes: Syntax[] = [];
  const triggers: Record<string, Trigger & { plugin: string }> = {};
  const claims: KeyClaim[] = [];
  const data: Record<string, NonNullable<typeof PluginFile.Type.data>> = {};
  const watches: Record<
    string,
    (host: PluginHost & Pick<WatchContext, 'readInstances' | 'deliver'>) => Promise<() => Promise<void>>
  > = {};
  const runners: Record<string, (host: PluginHost & RunnerHost) => Layer.Layer<never, unknown>> = {};
  const auths: Record<string, (host: PluginHost) => ReturnType<AuthMember<unknown>>> = {};
  const env: Record<string, readonly string[]> = {};
  const pages: (Pick<typeof StudioPage.Type, 'title' | 'page' | 'dataSchema'> & {
    name: string;
    read: (hosts: InstanceHosts) => ReturnType<(typeof StudioPage.Type)['read']>;
    watch: (hosts: InstanceHosts) => readonly string[];
  })[] = [];
  const plugins = list.map((definition, i) => {
    const decoded = Schema.decodeUnknownResult(PluginFile, { onExcessProperty: 'error' })(definition);
    if (Result.isFailure(decoded)) throw new Error(`plugins[${i}]: ${decoded.failure.message}`);
    return decoded.success;
  });
  for (const name of Object.keys(settings ?? {}))
    if (!plugins.some(plugin => plugin.name === name)) throw new Error(`plugins.${name}: unknown plugin`);
  for (const plugin of plugins) {
    const { name } = plugin;
    if (Object.hasOwn(env, name)) throw new Error(`plugin ${name} is listed twice`);
    const configured = settings?.[name];
    if (!plugin.settingsSchema && configured !== undefined && JSON.stringify(configured) !== '{}')
      throw new Error(`plugins.${name}: plugin has no settingsSchema`);
    if (!plugin.manifest && (plugin.on || Object.keys(plugin.tools).length))
      throw new Error(`plugin ${name}: tools and hooks run in a plugin service; list it with makeRemotePlugin`);
    const decoded = settings && plugin.settingsSchema && parseSettings(plugin.settingsSchema, configured ?? {}, name);
    const { tracker, runner, auth, watch } = plugin;
    env[name] = plugin.env ?? [];
    const context = (h: PluginHost): PluginContext<unknown> => ({
      settings: decoded,
      env: Object.fromEntries(
        env[name]!.flatMap(variable => (h.env[variable] ? [[variable, Redacted.make(h.env[variable])]] : []))
      ),
      files: makePluginFiles(h.data, name),
      log: message => console.error(`${name}: ${message}`),
    });
    if (tracker) trackers[name] = h => tracker({ ...h, ...context(h) });
    if (plugin.syntax) syntaxes.push(plugin.syntax);
    const { key, claims: claimed = [] } = plugin.manifest ?? {};
    const own = key ? (['settings', 'workflow', 'step'] as const).map(at => ({ at, key: name, schema: key })) : [];
    claims.push(...[...own, ...claimed].map(claim => ({ ...claim, plugin: name })));
    if (plugin.data) data[name] = plugin.data;
    for (const [key, trigger] of Object.entries(plugin.triggers ?? {})) {
      if (Object.hasOwn(triggers, key))
        throw new Error(`plugin ${name}: trigger ${key} already defined in plugin ${triggers[key]!.plugin}`);
      triggers[key] = { ...trigger, plugin: name };
    }
    if (watch) watches[name] = h => watch({ ...h, ...context(h) });
    if (runner) runners[name] = h => runner({ ...h, ...context(h) });
    if (auth) auths[name] = h => auth(context(h));
    if (plugin.on) hooks.push({ plugin: name, context, ...plugin.on });
    if (plugin.studio) {
      const { title, dataSchema, page, read, watch } = plugin.studio;
      const actual = await realpath(fileURLToPath(page));
      if (extname(actual) !== '.tsx' || !(await lstat(actual)).isFile())
        throw new Error(`plugin ${name}: studio page needs a TSX file`);
      pages.push({
        name,
        title,
        dataSchema,
        page: pathToFileURL(actual),
        read: hosts => read(decoded, hosts),
        watch: hosts => {
          const roots = watch?.(decoded, hosts) ?? [];
          if (!Array.isArray(roots) || !roots.every(root => typeof root === 'string'))
            throw new Error(`plugin ${name}: studio watch needs paths`);
          return roots;
        },
      });
    }
    for (const tool of Object.keys(plugin.tools)) {
      if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(tool)) throw new Error(`plugin ${name}: invalid tool name ${tool}`);
      if (isReserved(tool)) throw new Error(`plugin ${name}: tool ${tool} is a harness built-in`);
      if (Object.hasOwn(tools, tool))
        throw new Error(`plugin ${name}: tool ${tool} already defined in plugin ${tools[tool]!.plugin}`);
      const definition = plugin.tools[tool]!;
      const schema = asSchema(definition.inputSchema);
      if ((await schema.jsonSchema).type !== 'object' || !schema.validate)
        throw new Error(`plugin ${name}: tool ${tool} needs an object inputSchema with validation`);
      tools[tool] = { tool: definition, plugin: name, context };
    }
  }
  return {
    tools,
    pages,
    hooks,
    trackers,
    syntaxes,
    triggers,
    keys: makeKeyClaims(claims),
    data,
    watches,
    runners,
    auths,
    env,
  };
};
