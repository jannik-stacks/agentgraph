import { readFileUnder, writeFileUnder } from './read.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { tool as aiTool, jsonSchema, type JSONSchema7, type Tool, type ToolExecutionOptions } from 'ai';
import { Config, Effect, type Layer, Redacted, Result, Schema, SchemaIssue, Struct } from 'effect';
import type { Applied, Event, EventCall, Move, Issue, Subject } from './event.ts';
import { type KeyClaim, type KeyLocation, keyLocations, makeKeyClaims, readPluginName } from './keys.ts';
import { isRecord, ownerPattern } from './meta.ts';
import { makeJsonSchema, type RequestHook, type RequestHost, makeHandler } from './define.ts';
import { makeDispatch, makeHandlers } from './dispatch.ts';
import type { Proposal } from './proposal.ts';
import type { Subjects } from './subjects.ts';
import { ContainerSettings, makeDockerArgs, makeProcessArgs, startGroup } from './serve.ts';
import type { Run } from './types.ts';
import {
  CallTool,
  type CheckLogin,
  Handle,
  OpenWorkspace,
  ReadCredential,
  type Requests,
  RunCommand,
  runRequest,
  type SessionResult,
} from './requests.ts';
import type { Rpc } from 'effect/rpc';
import { readCredential } from './command.ts';
import type { PageHost } from './page.ts';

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

export type PluginHost = { data: string; env: Readonly<Record<string, string | undefined>> };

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
  Config.all({ data: readDataDir, env: readPluginEnv(Object.values(env).flat()) });

export type ToolContext<S = undefined, K = undefined> = PluginContext<S> & {
  readonly key: K | undefined;
  readonly repo: string;
  readonly run?: string;
  readonly instance?: string;
  readonly tracker?: RequestHost['tracker'];
  readonly readFile: (ref: string) => Promise<{ bytes: Uint8Array; type: 'image/png' | 'image/jpeg' }>;
} & Pick<RequestHost, 'call' | 'send'> &
  Partial<Pick<RequestHost, 'subject' | 'claim'>> &
  Pick<ToolExecutionOptions<unknown>, 'abortSignal'>;

export { PositiveInt } from './event.ts';
export { type RequestContext, definePlugin, makeHandler } from './define.ts';
export { FindSubjects, findSubjects, ReadBase, ReadSubject } from './subjects.ts';
export { ReadEvents } from './plugins/requests.ts';
export {
  CheckLogin,
  engine,
  readRequest,
  Refused,
  RunCommand,
  type PluginRequest,
  type Requests,
  RunView,
} from './requests.ts';
export { issueStatuses, writeChangedStatus, Status } from './plugins/status.ts';
export type { Event, EventCall, Move, Issue };

export type Trigger<W = unknown> = { settingsSchema: Schema.Codec<W, unknown> };
export { PageData, type PageHost, type PageView } from './page.ts';
export { sumHumanInteractions } from './results.ts';
export { spendMeasures } from './result.ts';
export { pickReadyEvents, pollEach, pollEvery, repeatPass, takeEachOnce } from './plugins/poll.ts';

type Written = { why: string } | Record<'ref' | 'base' | 'stat', string>;
export type CliHost = {
  instance: { data: string; dir: string; checkout: string; owner: string };
  layer: (trust?: readonly string[]) => Layer.Layer<Subjects>;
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

export type HookContext<S = undefined, K = undefined> = Omit<ToolContext<S, K>, 'readFile' | 'abortSignal'> &
  Omit<RequestHost, 'settings' | 'env' | 'repo' | 'files' | 'log' | 'write'> & {
    readonly write: (
      issue: number,
      proposal: Extract<Proposal, { kind: 'comment' | 'label' | 'react' | 'field' }>
    ) => Promise<Applied>;
  };

export type SessionHook<S = undefined, K = undefined> = (
  input: Rpc.Payload<Requests['session.checked']> & {
    run: Pick<Run, 'id' | 'subject' | 'workflow' | 'step' | 'status' | 'tries' | 'rounds' | 'waiting'>;
  },
  context: HookContext<S, K>
) => typeof SessionResult.Encoded | void | Promise<typeof SessionResult.Encoded | void>;

export const tool = <A, I, S = undefined>(definition: {
  description: string;
  inputSchema: Schema.Codec<A, I>;
  execute: (input: A, context: ToolContext<S>) => unknown;
}): Tool<A, unknown, ToolContext<S>> => {
  const advertised = makeJsonSchema(definition.inputSchema);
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
  status?: (
    input: Rpc.Payload<Requests['status.changed']>,
    context: HookContext<S, K>
  ) => Rpc.Success<Requests['status.changed']> | Promise<Rpc.Success<Requests['status.changed']>>;
  session?: SessionHook<S, K>;
  drafts?: (
    input: Rpc.Payload<Requests['drafts.freeze']>,
    context: HookContext<S, K>
  ) => Promise<Rpc.Success<Requests['drafts.freeze']>>;
};

const hookKinds = ['status', 'session', 'drafts'] as const;

const fields = ['runner', 'triggers', 'key', 'claims'] as const;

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
  } & ([S] extends [undefined]
      ? { settingsSchema?: Schema.Codec<S, unknown> }
      : { settingsSchema: Schema.Codec<S, unknown> })
) => definition;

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
  on: Schema.optional(Schema.Struct({ status: onHook, session: onHook, instances: onHook, drafts: onHook })),
  page: Schema.optional(
    Schema.Struct({
      title: Schema.String,
      schema: Codec,
      read: Fn<(context: PluginContext<unknown> & PageHost) => Promise<unknown>>(),
      watch: Schema.optionalKey(Schema.Array(Schema.String)),
    })
  ),
  env: Schema.optional(Schema.Array(Schema.String)),
  runner: Schema.optional(Fn<RunnerFactory<unknown>>()),
  triggers: Schema.optional(
    Schema.Record(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]*$/)), Schema.Struct({ settingsSchema: Codec }))
  ),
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

export const parseSettings = (schema: Schema.Codec<unknown, unknown>, value: unknown, name: string) => {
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
  if (!existsSync(path))
    throw new Error(`plugins.${name}: ${name} does not ship with the engine; key it by its ./path or npm: package`);
  return path;
};

const isNamed = (value: unknown): value is { name: string } => isRecord(value) && typeof value.name === 'string';

export const readPlugins = async (
  list: readonly unknown[],
  settings?: Record<string, unknown>,
  {
    isReserved = () => false,
    picks = readPicks({}),
    dir = process.cwd(),
    launch = makeDockerArgs,
    stopMs = 3000,
    data = Effect.runSync(Effect.orDie(readDataDir)),
  }: Partial<{
    isReserved: (name: string) => boolean;
    picks: Readonly<Record<string, string>>;
    dir: string;
    launch: Parameters<typeof startGroup>[1];
    stopMs: number;
    data: string;
  }> = {}
) => {
  const loaded = [...list];
  const opens = (p: unknown) => isRecord(p) && isRecord(p.handles) && OpenWorkspace._tag in p.handles;
  if (!loaded.some(opens)) loaded.push((await import(pathToFileURL(findShipped('git')).href)).default);
  const configured: Record<string, unknown> = {};
  const specs = new Map<string, Parameters<typeof startGroup>[0]>();
  const entries = Object.entries(settings ?? {}).map(([key, value]) => {
    const module = findModule(key, dir);
    const name = readPluginName(key);
    configured[name] = isRecord(value) ? Struct.omit(value, ['container', 'group']) : value;
    if (!isRecord(value) || (value.container === undefined && value.group === undefined)) return { key, module, name };
    const container =
      value.container === undefined
        ? undefined
        : (parseSettings(ContainerSettings, value.container, `${key}.container`) as typeof ContainerSettings.Type);
    const group =
      value.group === undefined ? name : (parseSettings(Schema.String, value.group, `${key}.group`) as string);
    const at = value.group === undefined ? `plugin ${name}` : `group ${group}`;
    const spec = specs.get(at) ?? { name: group, plugins: [], container, data, stopMs };
    specs.set(at, spec);
    if (!isDeepStrictEqual(spec.container, container))
      throw new Error(
        `plugins.${key}.container: group ${group} runs with other container settings; set the same on every plugin in it`
      );
    spec.plugins.push({ name, module: module ?? findShipped(key), settings: configured[name] });
    return { key, module, name, spec, index: spec.plugins.length - 1 };
  });
  for (const { key, module, name, spec, index } of entries) {
    const plugin: unknown = spec
      ? (
          await startGroup(spec, spec.container === undefined ? makeProcessArgs : launch, plugin =>
            openRequests(plugin, { ...Effect.runSync(Effect.orDie(readPluginHost(env))), data })
          )
        )[index]
      : module && (await import(pathToFileURL(module).href)).default;
    if (isNamed(plugin) && plugin.name !== name)
      throw new Error(`plugins.${key}: serves a plugin named ${plugin.name}`);
    if (module) loaded.push(plugin);
    else if (plugin) loaded[loaded.findIndex(other => isNamed(other) && other.name === key)] = plugin;
  }
  const tools: Record<string, { tool: Tool; plugin: string; context: (h: PluginHost) => PluginContext<unknown> }> = {};
  const hooks: ({
    plugin: string;
  } & Partial<
    Record<(typeof hookKinds)[number], (input: unknown, context: HookContext<unknown, unknown>) => Promise<unknown>>
  >)[] = [];
  const triggers: Record<string, Trigger & { plugin: string }> = {
    archived: { settingsSchema: Schema.NullOr(Schema.Struct({})), plugin: 'engine' },
  };
  const claims: KeyClaim[] = [];
  const instancesChanged: Record<
    string,
    (host: PluginHost & Rpc.Payload<Requests['instances.changed']>) => Promise<unknown>
  > = {};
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
      handles: makeHandler(ReadCredential, ({ reference }, host) =>
        readCredential(reference, host, table.handlers.get(RunCommand._tag)?.plugin)
      ),
    },
  ];
  const openRequests = (
    plugin: string,
    h: PluginHost & Partial<Pick<RequestHost, 'repo' | 'tracker'>>,
    signal = new AbortController().signal,
    subject?: Subject,
    operation = plugin === 'engine' ? randomUUID() : plugin
  ) =>
    makeDispatch(table, other => ({
      ...contexts[other]!(h),
      ...Struct.pick(h, ['repo', 'tracker']),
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
    const { runner, page } = plugin;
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
    const own = plugin.key
      ? (['settings', 'workflow', 'step'] as const).map(at => ({ at, key: name, schema: plugin.key! }))
      : [];
    const listed = [...own, ...(plugin.claims ?? [])];
    claims.push(...listed.flatMap(c => (c.at === 'on' ? [] : [{ ...c, at: c.at, plugin: name }])));
    for (const [verb, cli] of Object.entries(plugin.cli ?? {})) {
      if (Object.hasOwn(verbs, verb)) throw new Error(`plugin ${name}: verb ${verb} is listed twice`);
      verbs[verb] = cli;
    }
    const placedTriggers = listed.flatMap(c =>
      c.at === 'on' ? [[c.key, { settingsSchema: c.schema } as Trigger] as const] : []
    );
    for (const [key, trigger] of [...Object.entries(plugin.triggers ?? {}), ...placedTriggers]) {
      const known = triggers[key];
      if (known && known.settingsSchema !== trigger.settingsSchema)
        throw new Error(`plugin ${name}: trigger ${key} already defined in plugin ${known.plugin}`);
      triggers[key] ??= { ...trigger, plugin: name };
    }
    if (runner) runners[name] = h => runner({ ...h, ...context(h) });
    contexts[name] = context;
    const on = plugin.on ?? {};
    const changed = on.instances;
    if (changed) instancesChanged[name] = ({ instances, ...h }) => changed({ instances }, openRequests(name, h));
    const wrap = (run: RequestHook) => (input: unknown, c: HookContext<unknown, unknown>) =>
      run(input, { ...c, key: readKey(c.key) } as RequestHost);
    const hooked = hookKinds.flatMap(kind => (on[kind] ? [[kind, wrap(on[kind])]] : []));
    if (hooked.length > 0) hooks.push({ plugin: name, ...Object.fromEntries(hooked) });
    const handles = plugin.handles ?? {};
    for (const request of Object.keys(handles)) if (Object.hasOwn(picks, request)) (offered[request] ??= []).push(name);
    handling.push({
      name,
      handles: Object.fromEntries(
        Object.entries(handles).filter(
          ([request]) => request !== CallTool._tag && (!Object.hasOwn(picks, request) || picks[request] === name)
        )
      ),
    });
    const called = handles[CallTool._tag];
    for (const [tool, listed] of Object.entries(called?.tools ?? {})) {
      const qualified = `${name}.${tool}`;
      tools[qualified] = {
        tool: aiTool<unknown, unknown, ToolContext>({
          description: listed.description,
          inputSchema: jsonSchema(listed.input as JSONSchema7, { validate: value => ({ success: true, value }) }),
          execute: async (input, { context: c, abortSignal }) => {
            if (!c.run) throw new Error(`${qualified} needs a run`);
            const host = {
              ...Struct.pick(c, ['settings', 'env', 'files', 'log', 'call', 'send', 'repo', 'claim']),
              ...(c.tracker && { tracker: c.tracker }),
              caller: 'engine',
              subject: c.subject,
              operation: randomUUID(),
              key: readKey(c.key),
              signal: abortSignal ?? new AbortController().signal,
            };
            const payload = { id: c.run, ...(c.instance !== undefined && { instance: c.instance }), tool, input };
            return runRequest(qualified, CallTool, 'encode', payload, encoded => called!.hook(encoded, host));
          },
        }),
        plugin: name,
        context,
      };
    }
    if (page)
      pages[name] = {
        title: page.title,
        ...(page.watch && { watch: page.watch }),
        read: async h => Schema.encodeUnknownSync(page.schema)(await page.read({ ...h, ...context(h) })),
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
  const shown = Object.keys(tools).map(tool => tool.replace('.', '_'));
  const twice = shown.find((tool, i) => shown.indexOf(tool) !== i);
  if (twice) throw new Error(`plugins: two tools show as ${twice}`);
  const table = makeHandlers(handling);
  return {
    ...table,
    contexts,
    tools,
    pages,
    hooks,
    triggers,
    keys: makeKeyClaims(claims),
    instancesChanged,
    runners,
    offered,
    verbs,
    openRequests,
    env,
  };
};
