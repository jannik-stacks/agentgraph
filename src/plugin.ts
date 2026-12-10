import { readFileUnder, readPluginEnv, writeFileUnder } from './read.ts';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Config, Effect, Redacted, Result, Schema, SchemaIssue, Struct } from 'effect';
import type { EventCall, Move, Subject } from './event.ts';
import type { Event, Issue } from './plugins/events.ts';
import { type KeyClaim, makeKeyClaims, readPluginName } from './keys.ts';
import { isRecord, ownerPattern } from './meta.ts';
import { PluginFile, makeHandler } from './define.ts';
import type { PluginContext, PluginFiles, RunnerHost, CliVerb } from './define.ts';
import { makeDispatch, makeHandlers } from './dispatch.ts';
import { ContainerSettings, makeDockerArgs, makeProcessArgs, makeGroups } from './serve.ts';
import {
  CallTool,
  type Handle,
  type RequestHost,
  type RequestHook,
  type CheckLogin,
  OpenWorkspace,
  CloseWorkspace,
  ReadCredential,
  type Requests,
  RunCommand,
  ReplayCommand,
  runRequest,
} from './requests.ts';
import type { Rpc } from 'effect/rpc';
import { makeSharedRunner, runRunnerCommand, readRunnerOutput } from './plugins/runners/serve.ts';
import { readCredential } from './command.ts';
import type { PageHost } from './page.ts';

export type PluginHost = { data: string; env: Readonly<Record<string, string | undefined>> } & Partial<
  Pick<RequestHost, 'signal'>
>;

export const makePluginFiles = (data: string, name: string): PluginFiles => {
  const root = join(data, 'plugins', name);
  return {
    dir: root,
    read: path => readFileUnder(root, path),
    write: (path, text) => writeFileUnder(root, path, text),
  };
};

export const readDataDir = Config.String('AGENTGRAPH_DATA').pipe(Config.withDefault(join(homedir(), '.agentgraph')));

export const readPluginHost = (env: Record<string, readonly string[]>) =>
  Config.all({ data: readDataDir, env: readPluginEnv(Object.values(env).flat()) });

export { PositiveInt } from './event.ts';
export type { PluginContext, PluginFiles, RunnerHost, CliHost, CliVerb } from './define.ts';
export { type RequestContext, type RequestHost, definePlugin, makeHandler, makeWatchAction } from './define.ts';
export { FindSubjects, findSubjects, ReadBase, ReadSubject } from './subjects.ts';
export { ListRunRecords, ReadEvents, ReadRunFacts } from './plugins/requests.ts';
export {
  CheckLogin,
  engine,
  readRequest,
  Refused,
  RunCommand,
  ReplayCommand,
  type PluginRequest,
  type Requests,
  RunView,
} from './requests.ts';
export { issueStatuses, writeChangedStatus, Status } from './plugins/status.ts';
export type { Event, EventCall, Move, Issue };

type Trigger = { settingsSchema: KeyClaim['schema'] };
export { PageData, type PageHost, type PageView } from './page.ts';
export { sumHumanInteractions } from './plugins/interactions.ts';
export { PolicyMatch, PolicyWatch, spendMeasures } from './result.ts';
export { pickReadyEvents, pollEach, pollEvery, repeatPass, takeEachOnce } from './plugins/poll.ts';

export type AuthRequest = Pick<IncomingMessage, 'headers'> & { url: URL; form?: URLSearchParams };

export type AuthResult = typeof CheckLogin.successSchema.Type;

export const readPicks = (env: Readonly<Record<string, string | undefined>>) => ({
  'command.run': env.AGENTGRAPH_RUNNER || 'local',
  'login.check': env.AGENTGRAPH_AUTH || 'token',
});

const hookKinds = ['status', 'session', 'drafts'] as const;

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
    picks: selected = readPicks({}),
    dir = process.cwd(),
    launch = makeDockerArgs,
    stopMs = 3000,
    signal,
    data = Effect.runSync(Effect.orDie(readDataDir)),
  }: Partial<{
    picks: Readonly<Record<string, string>>;
    dir: string;
    signal: AbortSignal;
    launch: Parameters<ReturnType<typeof makeGroups>['startGroup']>[1];
    stopMs: number;
    data: string;
  }> = {}
) => {
  signal?.throwIfAborted();
  const { startGroup, close } = makeGroups(signal);
  await using rollback = new AsyncDisposableStack();
  rollback.defer(close);
  const stop = () => void close();
  signal?.addEventListener('abort', stop, { once: true });
  if (Object.hasOwn(selected, ReplayCommand._tag) && selected[ReplayCommand._tag] !== selected[RunCommand._tag])
    throw new Error('command.replay must use the command.run runner');
  const picks = selected[RunCommand._tag]
    ? { ...selected, [ReplayCommand._tag]: selected[RunCommand._tag]! }
    : selected;
  const loaded = [...list];
  const opens = (p: unknown) => isRecord(p) && isRecord(p.handles) && OpenWorkspace._tag in p.handles;
  let automatic: unknown;
  if (!loaded.some(opens)) {
    if (!loaded.some(p => isNamed(p) && p.name === 'git'))
      loaded.push((await import(pathToFileURL(findShipped('git')).href)).default);
    automatic = (await import(pathToFileURL(findShipped('workspace')).href)).default;
    loaded.push(automatic);
  }
  if (!loaded.some(p => isNamed(p) && p.name === 'workflow'))
    loaded.push((await import(pathToFileURL(findShipped('workflow')).href)).default);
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
    if (module) {
      if (
        automatic &&
        opens(plugin) &&
        (!Object.hasOwn(picks, OpenWorkspace._tag) || picks[OpenWorkspace._tag] === name)
      ) {
        loaded.splice(loaded.indexOf(automatic), 1);
        automatic = undefined;
      }
      loaded.push(plugin);
    } else if (plugin) loaded[loaded.findIndex(other => isNamed(other) && other.name === key)] = plugin;
  }
  const tools: Record<
    string,
    NonNullable<typeof Handle.Type.tools>[string] & {
      plugin: string;
      call: (payload: Omit<Rpc.Payload<typeof CallTool>, 'tool'>, host: RequestHost) => Promise<unknown>;
    }
  > = {};
  const hooks: ({ plugin: string } & Partial<Record<(typeof hookKinds)[number], RequestHook>>)[] = [];
  const triggers: Record<string, Trigger & { plugin: string }> = {
    archived: { settingsSchema: Schema.NullOr(Schema.Struct({})), plugin: 'engine' },
  };
  const claims: KeyClaim[] = [];
  const instancesChanged: Record<
    string,
    (host: PluginHost & Rpc.Payload<Requests['instances.changed']>) => Promise<unknown>
  > = {};
  const runners: Record<
    string,
    (host: PluginHost & RunnerHost) => ReturnType<NonNullable<typeof PluginFile.Type.runner>>
  > = {};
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
    signal = h.signal ?? new AbortController().signal,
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
    if (!(plugin.settingsSchema ?? placed) && JSON.stringify(value ?? {}) !== '{}')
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
    const listed = plugin.claims ?? [];
    claims.push(...listed.flatMap(c => (c.at === 'on' ? [] : [{ ...c, at: c.at, plugin: name }])));
    for (const [verb, cli] of Object.entries(plugin.cli ?? {})) {
      if (Object.hasOwn(verbs, verb)) throw new Error(`plugin ${name}: verb ${verb} is listed twice`);
      verbs[verb] = cli;
    }
    for (const { key, schema, at } of listed) {
      if (at !== 'on') continue;
      const known = triggers[key];
      if (known && known.settingsSchema !== schema)
        throw new Error(`plugin ${name}: trigger ${key} already defined in plugin ${known.plugin}`);
      triggers[key] ??= { settingsSchema: schema, plugin: name };
    }
    if (runner) runners[name] = h => makeSharedRunner(runner({ ...h, ...context(h) }));
    contexts[name] = context;
    const on = plugin.on ?? {};
    const changed = on.instances;
    if (changed) instancesChanged[name] = ({ instances, ...h }) => changed({ instances }, openRequests(name, h));
    const hooked = hookKinds.flatMap(kind => (on[kind] ? [[kind, on[kind]]] : []));
    if (hooked.length > 0) hooks.push({ plugin: name, ...Object.fromEntries(hooked) });
    if (runner && plugin.handles?.[RunCommand._tag]) throw new Error(`plugin ${name} handles command.run twice`);
    if (runner && plugin.handles?.[ReplayCommand._tag]) throw new Error(`plugin ${name} handles command.replay twice`);
    const handles: NonNullable<typeof PluginFile.Type.handles> = {
      ...(runner && makeHandler(RunCommand, runRunnerCommand)),
      ...(runner && makeHandler(ReplayCommand, readRunnerOutput)),
      ...plugin.handles,
    };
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
    for (const [tool, listed] of Object.entries(called?.tools ?? {}))
      tools[`${name}.${tool}`] = {
        ...listed,
        plugin: name,
        call: (payload, host) =>
          runRequest(`${name}.${tool}`, CallTool, 'encode', { ...payload, tool }, encoded =>
            called!.hook(encoded, host)
          ),
      };
    if (page)
      pages[name] = {
        title: page.title,
        ...(page.watch && { watch: page.watch }),
        read: async h => Schema.encodeUnknownSync(page.schema)(await page.read({ ...h, ...context(h) })),
      };
  }
  const shown = Object.keys(tools).map(tool => tool.replace('.', '_'));
  const twice = shown.find((tool, i) => shown.indexOf(tool) !== i);
  if (twice) throw new Error(`plugins: two tools show as ${twice}`);
  const table = makeHandlers(handling);
  const registry = {
    close,
    ...table,
    implicitWorkspace:
      !!automatic &&
      !Object.hasOwn(picks, OpenWorkspace._tag) &&
      !Object.hasOwn(picks, CloseWorkspace._tag) &&
      !entries.some(entry => entry.name === table.handlers.get(OpenWorkspace._tag)?.plugin),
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
  signal?.removeEventListener('abort', stop);
  signal?.throwIfAborted();
  rollback.move();
  return registry;
};
