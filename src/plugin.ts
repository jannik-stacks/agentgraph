import { getSha } from './hash.ts';
import { readFileUnder, readOrUndefined, writeFileUnder } from './read.ts';
import { readFileSync } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, sep } from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tool as aiTool, asSchema, jsonSchema, type JSONSchema7, type Tool, type ToolExecutionOptions } from 'ai';
import { Config, Effect, type Layer, Redacted, Result, Schema, SchemaIssue, SchemaRepresentation } from 'effect';
import type { Applied, Event, EventCall, Move, Issue, IssueStatus } from './event.ts';
import { JsonValue, ownerPattern } from './meta.ts';
import type { TokenCounts } from './prices.ts';
import type { Proposal } from './proposal.ts';
import type { InstanceHosts, Run, Trace } from './types.ts';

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
  read: (path: string) => Promise<string | undefined>;
  write: (path: string, text: string) => Promise<void>;
};

export type PluginContext<S = undefined> = {
  readonly settings: S;
  readonly env: Readonly<Record<string, Redacted.Redacted>>;
  readonly files: PluginFiles;
  readonly log: (message: string) => void;
};

export type PluginHost = { data: string; env: Readonly<Record<string, string | undefined>> };

export const makePluginFiles = (data: string, name: string): PluginFiles => {
  const root = join(data, 'plugins', name);
  return { read: path => readFileUnder(root, path), write: (path, text) => writeFileUnder(root, path, text) };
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

export const readPluginHost = (names: readonly string[]) =>
  Config.all({ data: readDataDir, env: readPluginEnv(names) });

export type ToolContext<S = undefined> = PluginContext<S> & {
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

export type HookContext<S = undefined> = Omit<ToolContext<S>, 'readFile' | 'abortSignal'> & {
  readonly meta: { readonly read: () => JsonValue | undefined };
  readonly write: (
    issue: number,
    proposal: Extract<Proposal, { kind: 'comment' | 'label' | 'react' | 'field' }>
  ) => Promise<Applied>;
};

export const Patch = Schema.Struct({ meta: Schema.optionalKey(JsonValue) });
export type Patch = typeof Patch.Type;

type RunHook<I, S> = (input: I & { run: string }, context: HookContext<S>) => Patch | void | Promise<Patch | void>;

type HookMove = Move | ({ move: Move } & Pick<Extract<Trace, { hook: unknown }>['hook'], 'why' | 'usd'>) | undefined;

export type EventHook<S = undefined> = (
  input: {
    event: Event;
    issue: Pick<Issue, 'number' | 'labels' | 'author'>;
    run: Pick<Run, 'id' | 'workflow' | 'step' | 'status'>;
    move?: Move;
  },
  context: HookContext<S> & {
    readonly signal: AbortSignal;
    readonly priceUsd: (model: string, tokens: Partial<TokenCounts>) => number | undefined;
  }
) => HookMove | Promise<HookMove>;

export type SessionHook<S = undefined> = (
  input: {
    run: Pick<Run, 'id' | 'workflow' | 'step' | 'status' | 'tries' | 'rounds' | 'waiting'>;
    issue?: Pick<Issue, 'number' | 'labels'> & { events: readonly Event[] };
    spend: { usd: number; unpriced?: string };
    minutes: number;
    stop?: 'timeout';
  },
  context: HookContext<S>
) => typeof SessionResult.Encoded | void | Promise<typeof SessionResult.Encoded | void>;
export const SessionResult = Schema.UndefinedOr(
  Schema.Struct({
    ...Patch.fields,
    call: Schema.optionalKey(
      Schema.Struct({ verb: Schema.Literal('wait'), input: Schema.Struct({ why: Schema.NonEmptyString }) })
    ),
    minutes: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
    costNote: Schema.optionalKey(Schema.String),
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

type PluginHooks<S> = {
  event?: EventHook<S>;
  status?: RunHook<StatusChange, S>;
  delivery?: RunHook<{ issue: number; events: Event[] }, S>;
  end?: RunHook<Pick<Run, 'issue' | 'status'>, S>;
  session?: SessionHook<S>;
};

const members = ['studio', 'tracker', 'runner', 'auth', 'syntax', 'triggers', 'watch'] as const;

export const makePlugin = <
  S = undefined,
  D = unknown,
  I = D,
  T = unknown,
  H = InstanceHosts,
  L extends Layer.Layer<never, unknown> = Layer.Layer<never, unknown>,
  W extends Record<string, unknown> = Record<string, unknown>,
>(
  definition: Omit<
    typeof PluginFile.Type,
    'settingsSchema' | 'repoSettingsSchema' | 'tools' | 'on' | (typeof members)[number]
  > & {
    repoSettingsSchema?: Schema.Top;
    tracker?: TrackerMember<S, T>;
    syntax?: Syntax;
    runner?: RunnerMember<S, L>;
    auth?: AuthMember<S>;
    studio?: Omit<typeof StudioPage.Type, 'dataSchema' | 'read' | 'watch'> & {
      dataSchema: Schema.Codec<D, I>;
      read: (settings: S, hosts: H) => Effect.Effect<D, unknown>;
      watch?: (settings: S, hosts: H) => readonly string[];
    };
    tools?: Record<string, Tool<Parameters<NonNullable<Tool['execute']>>[0], unknown, ToolContext<S>>>;
    on?: PluginHooks<S>;
    triggers?: { [K in keyof W]: Trigger<W[K]> };
    watch?: WatchMember<S>;
  } & ([S] extends [undefined]
      ? { settingsSchema?: Schema.Codec<S, unknown> }
      : { settingsSchema: Schema.Codec<S, unknown> })
) => ({ ...definition, tools: definition.tools ?? {} });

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
  repoSettingsSchema: Schema.optional(Codec),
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
      event: Schema.optional(Fn<NonNullable<PluginHooks<unknown>['event']>>()),
      status: Schema.optional(Fn<NonNullable<PluginHooks<unknown>['status']>>()),
      delivery: Schema.optional(Fn<NonNullable<PluginHooks<unknown>['delivery']>>()),
      end: Schema.optional(Fn<NonNullable<PluginHooks<unknown>['end']>>()),
      session: Schema.optional(Fn<NonNullable<PluginHooks<unknown>['session']>>()),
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

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const mergeSettings = (under: Record<string, unknown>, over: Record<string, unknown>) =>
  Object.fromEntries(
    Object.keys({ ...under, ...over }).map(name => {
      const [a, b] = [under[name], over[name]];
      return [name, isRecord(a) && isRecord(b) ? { ...a, ...b } : b === undefined ? a : b];
    })
  );

const decodeSettings = (schema: Schema.Codec<unknown, unknown>, value: unknown, name: string) => {
  const result = Schema.decodeUnknownResult(schema, { onExcessProperty: 'error' })(value);
  if (Result.isSuccess(result)) return result.success;
  throw new Error(
    SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue)
      .issues.map(issue => `${['plugins', name, ...(issue.path ?? [])].join('.')}: ${issue.message}`)
      .join('\n')
  );
};

export const readPlugins = async (
  dir: string | undefined,
  settings: Record<string, unknown> = {},
  {
    isReserved = () => false,
    builtins = [],
    origin = 'repo',
    listed = {},
  }: {
    isReserved?: (name: string) => boolean;
    builtins?: readonly unknown[];
    origin?: 'host' | 'repo';
    listed?: Record<string, unknown>;
  } = {}
) => {
  const repo = origin === 'repo' ? listed : {};
  const merged = mergeSettings(repo, origin === 'host' ? mergeSettings(listed, settings) : settings);
  const files: Record<string, string> = {};
  const origins: Record<string, 'shipped' | typeof origin> = {};
  const owners: Record<string, string> = {};
  const tools: Record<string, { tool: Tool; plugin: string; context: (host: PluginHost) => PluginContext<unknown> }> =
    {};
  const hooks: ({
    plugin: string;
    from: 'shipped' | typeof origin;
    context: (host: PluginHost) => PluginContext<unknown>;
  } & NonNullable<typeof PluginFile.Type.on>)[] = [];
  const trackers: Record<string, (host: PluginHost & TrackerHost) => unknown> = {};
  const syntaxes: Syntax[] = [];
  const triggers: Record<string, Trigger & { plugin: string }> = {};
  const watches: Record<
    string,
    (host: PluginHost & Pick<WatchContext, 'readInstances' | 'deliver'>) => Promise<() => Promise<void>>
  > = {};
  const runners: Record<string, (host: PluginHost & RunnerHost) => Layer.Layer<never, unknown>> = {};
  const auths: Record<string, (host: PluginHost) => ReturnType<AuthMember<unknown>>> = {};
  const pages: (Pick<typeof StudioPage.Type, 'title' | 'page' | 'dataSchema'> & {
    name: string;
    builtin: boolean;
    read: (hosts: InstanceHosts) => ReturnType<(typeof StudioPage.Type)['read']>;
    watch: (hosts: InstanceHosts) => readonly string[];
  })[] = [];
  const sources: { file: string; definition: unknown; origin: 'shipped' | typeof origin }[] = builtins.map(
    definition => ({ file: 'the built-in plugins', definition, origin: 'shipped' })
  );
  if (dir !== undefined) {
    const root = await realpath(dir);
    const files = ((await readdir(join(dir, 'plugins')).catch(readOrUndefined)) ?? [])
      .filter(file => file.endsWith('.ts'))
      .toSorted();
    for (const file of files) {
      const path = join(dir, 'plugins', file);
      const actual = await realpath(path);
      if (!actual.startsWith(root + sep)) throw new Error(`plugins/${file}: symlink escapes the graph`);
      if ((await lstat(path)).isSymbolicLink()) throw new Error(`plugins/${file}: symlink entries are not supported`);
      const hash = getSha(await readFile(actual));
      const source = await import(`${pathToFileURL(actual).href}?sha=${hash}`).catch(error => {
        throw new Error(`plugins/${file}: ${(error as Error).message}`, { cause: error });
      });
      sources.push({ file: `plugins/${file}`, definition: source.default, origin });
    }
  }
  const loaded: { file: string; plugin: typeof PluginFile.Type; from: 'shipped' | typeof origin }[] = [];
  for (const { file, definition, origin: from } of sources) {
    const decodedPlugin = Schema.decodeUnknownResult(PluginFile, { onExcessProperty: 'error' })(definition);
    if (Result.isFailure(decodedPlugin)) throw new Error(`${file}: ${decodedPlugin.failure.message}`);
    const plugin = decodedPlugin.success;
    const held = loaded.findIndex(l => l.plugin.name === plugin.name);
    if (held !== -1 && (loaded[held]!.from !== 'shipped' || from !== 'host'))
      throw new Error(`${file}: plugin ${plugin.name} already defined in ${loaded[held]!.file}`);
    if (held !== -1) loaded.splice(held, 1);
    loaded.push({ file, plugin, from });
  }
  for (const name of Object.keys(merged)) {
    if (!loaded.some(l => l.plugin.name === name)) throw new Error(`plugins.${name}: unknown plugin`);
    if (repo[name] === false) throw new Error(`plugins.${name}: only host settings remove a plugin`);
  }
  for (const { file, plugin, from } of loaded.filter(l => merged[l.plugin.name] !== false)) {
    const { name } = plugin;
    const repoValue = Object.hasOwn(repo, name) ? repo[name] : undefined;
    const repoSchema = plugin.repoSettingsSchema ?? (from === 'repo' ? plugin.settingsSchema : undefined);
    if (repoValue !== undefined && !repoSchema) throw new Error(`plugins.${name}: a repo graph cannot set ${name}`);
    if (repoValue !== undefined) decodeSettings(repoSchema!, repoValue, name);
    const configured = merged[name];
    if (!plugin.settingsSchema && configured !== undefined && JSON.stringify(configured) !== '{}')
      throw new Error(`plugins.${name}: plugin has no settingsSchema`);
    const settings = plugin.settingsSchema && decodeSettings(plugin.settingsSchema, configured ?? {}, name);
    const names = Object.keys(plugin.tools);
    if (!names.length && !Object.values(plugin.on ?? {}).some(Boolean) && !members.some(member => plugin[member]))
      throw new Error(`${file}: plugin has none of tools, hooks, ${members.join(', ')}`);
    const { tracker, env = [], runner, auth, watch } = plugin;
    for (const variable of env) {
      if (Object.hasOwn(owners, variable))
        throw new Error(`${file}: env ${variable} belongs to plugin ${owners[variable]}`);
      owners[variable] = name;
    }
    const context = (h: PluginHost): PluginContext<unknown> => ({
      settings,
      env:
        from === 'repo'
          ? {}
          : Object.fromEntries(
              env.flatMap(variable => (h.env[variable] ? [[variable, Redacted.make(h.env[variable])]] : []))
            ),
      files: makePluginFiles(h.data, name),
      log: message => console.error(`${name}: ${message}`),
    });
    if (tracker) trackers[name] = h => tracker({ ...h, ...context(h) });
    if (plugin.syntax) syntaxes.push(plugin.syntax);
    for (const [key, trigger] of Object.entries(plugin.triggers ?? {})) {
      if (Object.hasOwn(triggers, key))
        throw new Error(`${file}: trigger ${key} already defined in ${files[triggers[key]!.plugin]}`);
      triggers[key] = { ...trigger, plugin: name };
    }
    if (watch && from === 'repo') throw new Error(`${file}: watch runs on the host; a repo plugin cannot have it`);
    if (watch) watches[name] = h => watch({ ...h, ...context(h) });
    if (runner) runners[name] = h => runner({ ...h, ...context(h) });
    if (auth) auths[name] = h => auth(context(h));
    if (plugin.on) hooks.push({ plugin: name, from, context, ...plugin.on });
    if (plugin.studio) {
      const { title, dataSchema, page, read, watch } = plugin.studio;
      const actual = await realpath(fileURLToPath(page));
      if (extname(actual) !== '.tsx' || !(await lstat(actual)).isFile())
        throw new Error(`${file}: studio page needs a TSX file`);
      pages.push({
        name,
        builtin: from === 'shipped',
        title,
        dataSchema,
        page: pathToFileURL(actual),
        read: hosts => read(settings, hosts),
        watch: hosts => {
          const roots = watch?.(settings, hosts) ?? [];
          if (!Array.isArray(roots) || !roots.every(root => typeof root === 'string'))
            throw new Error(`${file}: studio watch needs paths`);
          return roots;
        },
      });
    }
    files[name] = file;
    origins[name] = from;
    for (const tool of names) {
      if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(tool)) throw new Error(`${file}: invalid tool name ${tool}`);
      if (isReserved(tool)) throw new Error(`${file}: tool ${tool} is a harness built-in`);
      if (Object.hasOwn(tools, tool))
        throw new Error(`${file}: tool ${tool} already defined in ${files[tools[tool]!.plugin]}`);
      const definition = plugin.tools[tool]!;
      const schema = asSchema(definition.inputSchema);
      if ((await schema.jsonSchema).type !== 'object' || !schema.validate)
        throw new Error(`${file}: tool ${tool} needs an object inputSchema with validation`);
      tools[tool] = { tool: definition, plugin: name, context };
    }
  }
  const order = Object.keys(merged);
  const ranks = ['repo', 'host', 'shipped'];
  const rank = (hook: (typeof hooks)[number]) =>
    ranks.indexOf(hook.from) * (order.length + 1) +
    (order.includes(hook.plugin) ? order.indexOf(hook.plugin) : order.length);
  hooks.sort((a, b) => rank(a) - rank(b));
  return {
    tools,
    pages,
    hooks,
    trackers,
    syntaxes,
    triggers,
    watches,
    runners,
    auths,
    origins,
    env: Object.keys(owners),
  };
};
