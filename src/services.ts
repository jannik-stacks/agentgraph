import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { Config, ConfigProvider, Context, Effect, Layer, Option, Redacted, Schema, Struct } from 'effect';
import { type TrackerSetup } from './tracker.ts';
import { isCommittedGraph, makeSandbox } from './mirror.ts';
import {
  type HarnessSettings,
  harnessChoice,
  harnessSession,
  readHarnessFile,
  makeEnvProvider,
  parseModelUrls,
  splitNames,
} from './harnesses.ts';
import { parseGraphSettings, type Graph } from './folder.ts';
import {
  type PluginHost,
  readDataDir,
  readPluginEnv,
  readPlugins,
  type RunnerHost,
  type TrackerHost,
} from './plugin.ts';
import { readOrUndefined } from './read.ts';
import { plugins as builtins } from './plugins/index.ts';

export { builtins };

export const formatComment = (text: string) =>
  builtins.flatMap(p => ('syntax' in p && p.syntax ? [p.syntax.format({ verb: 'answer', input: { text } })] : []))[0] ??
  text;
import { Runner, sandboxImage, SandboxError } from './sandbox.ts';
import { readPricesPath } from './prices.ts';
import { checkLogs, fileStore } from './store.ts';
import type { Services } from './run/execute.ts';
import type { ServedInstance } from './run/watch.ts';

const proxyUrl = Config.String('AGENTGRAPH_PROXY_URL').pipe(Config.withDefault('http://gateway:4000/v1'));

const sessionEnv = new Set([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'AGENTGRAPH_CHATGPT_AUTH',
  'OPENCODE_AUTH_CONTENT',
]);

export const passed = Effect.flatMap(
  Config.schema(
    Schema.String.check(
      Schema.makeFilter(
        names =>
          splitNames(names).every(name => sessionEnv.has(name)) ||
          `AGENTGRAPH_SESSION_ENV may list only model login variables: ${[...sessionEnv].join(', ')}`
      )
    ),
    'AGENTGRAPH_SESSION_ENV'
  ).pipe(Config.withDefault('')),
  names =>
    Effect.map(
      Effect.forEach(splitNames(names), name => Effect.map(Config.Redacted(name), value => [name, value] as const)),
      Object.fromEntries<Redacted.Redacted>
    )
);

const readBuiltinEnv = readPluginEnv(builtins.flatMap(plugin => ('env' in plugin && plugin.env) || []));

export const readTrackerName = Config.all([
  Config.String('AGENTGRAPH_TRACKER').pipe(Config.withDefault('')),
  readBuiltinEnv,
]).pipe(
  Config.map(
    ([tracker, env]) =>
      tracker || (builtins.find(p => 'tracker' in p && 'env' in p && p.env?.some(name => env[name]))?.name ?? '')
  )
);

export const hostSettings = {
  data: readDataDir,
  every: Config.schema(
    Schema.NumberFromString.check(Schema.makeFilter(n => n > 0 || 'Expected minutes above 0')),
    'AGENTGRAPH_EVERY'
  ).pipe(Config.withDefault(5)),
  compress: Config.schema(
    Schema.NumberFromString.check(Schema.makeFilter(n => !Number.isNaN(n) || 'Expected a number')),
    'AGENTGRAPH_COMPRESS_DAYS'
  ).pipe(Config.withDefault(14)),
  image: Config.option(Config.String('AGENTGRAPH_IMAGE')).pipe(Config.map(Option.getOrUndefined)),
  runner: Config.String('AGENTGRAPH_RUNNER').pipe(Config.withDefault('local')),
  pluginEnv: readBuiltinEnv,
  plugins: Config.schema(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
    'AGENTGRAPH_PLUGINS'
  ).pipe(Config.withDefault({})),
};

export const readHostSettings = async (flags: Partial<Record<'data' | 'tracker', string | undefined>>) => {
  const s = await Effect.runPromise(
    Config.all({
      ...hostSettings,
      config: Config.option(Config.String('AGENTGRAPH_CONFIG')),
      tracker: readTrackerName,
    }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, makeEnvProvider()))
  );
  const tracker = flags.tracker || s.tracker || undefined;
  const data = resolve(flags.data ?? s.data);
  const file = join(data, 'config.ts');
  const config = Option.getOrElse(s.config, () => (existsSync(file) ? file : undefined));
  return { ...s, data, tracker, config };
};

export const readSettings = Config.all({
  ...hostSettings,
  ...harnessChoice,
  repo: Config.String('AGENTGRAPH_REPO'),
  graph: Config.option(Config.String('AGENTGRAPH_DIR')).pipe(Config.map(Option.getOrUndefined)),
  proxy: Config.all({
    url: proxyUrl,
    keys: Config.Redacted('AGENTGRAPH_PROXY_KEYS').pipe(Config.withDefault(Redacted.make(''))),
    models: Config.String('AGENTGRAPH_MODELS').pipe(Config.withDefault('')),
  }),
  prices: readPricesPath,
  cache: Config.String('AGENTGRAPH_CACHE_VOLUME').pipe(Config.withDefault('agentgraph-cache')),
  checkLogs: Config.Literals(checkLogs, 'AGENTGRAPH_CHECK_LOGS').pipe(Config.withDefault('all' as const)),
  studio: Config.String('AGENTGRAPH_STUDIO_URL').pipe(Config.withDefault('')),
  trust: Config.option(Config.String('AGENTGRAPH_TRUST')).pipe(
    Config.map(trust =>
      Option.getOrUndefined(trust)
        ?.split(',')
        .map(login => login.trim())
        .filter(Boolean)
    )
  ),
  tracker: readTrackerName,
  trackerDir: Config.String('AGENTGRAPH_TRACKER_DIR').pipe(Config.withDefault('')),
});

export type Settings = Config.Success<typeof readSettings>;

/** @internal */
export const settings = Effect.flatMap(readSettings, s => Effect.map(passed, p => ({ ...s, passed: p })));

type PluginGraph = { dir: string; fromRepo: boolean; committed?: boolean };

const readHostPlugins = async (graph?: PluginGraph, host: Record<string, unknown> = {}) => {
  const text = graph && (await readFile(join(graph.dir, 'settings.yaml'), 'utf8').catch(readOrUndefined));
  const settings = parseGraphSettings(text, () => {});
  const origin = graph?.fromRepo || graph?.committed ? 'repo' : 'host';
  return { ...(await readPlugins(graph?.dir, host, { builtins, origin, listed: settings?.plugins ?? {} })), settings };
};

const whereLoaded = {
  runner: 'the engine loads it only from a graph on the host, with --dir',
  tracker: 'the engine loads it only from a graph on the host, with --dir',
  auth: 'the studio loads it only from a graph on the host',
};

const whyUnpicked = (
  kind: keyof typeof whereLoaded,
  name: string,
  members: object,
  { origins }: Pick<Awaited<ReturnType<typeof readPlugins>>, 'origins'>,
  graph?: PluginGraph
) => {
  if (!Object.hasOwn(members, name))
    return Object.hasOwn(origins, name)
      ? `plugin ${name} has no ${kind}`
      : `no ${kind} plugin ${name}; ${kind}s: ${Object.keys(members).join(', ')}`;
  if (origins[name] === 'repo' && !graph?.committed)
    return `${kind} ${name} is a plugin of a graph read from the repo; ${whereLoaded[kind]}`;
  return undefined;
};

const findHostGraph = (s: Pick<Settings, 'graph' | 'data'>) =>
  s.graph && isAbsolute(s.graph) && existsSync(s.graph)
    ? { dir: s.graph, fromRepo: false, committed: isCommittedGraph(s, s.graph) }
    : undefined;

const pickRunner = async (name: string, graph?: PluginGraph, host?: Record<string, unknown>) => {
  const registry = await readHostPlugins(graph, host);
  const problem = whyUnpicked('runner', name, registry.runners, registry, graph);
  if (problem) return { problem };
  const plugin = registry.runners[name]!;
  const fail = (detail: string) => new SandboxError({ reason: 'infra', detail });
  return {
    runner: (host: PluginHost & RunnerHost) =>
      Layer.effect(
        Runner,
        Layer.build(plugin(host)).pipe(
          Effect.mapError(e => (e instanceof SandboxError ? e : fail(`runner ${name}: ${String(e)}`))),
          Effect.flatMap(context =>
            Effect.fromOption(Context.getOption(context, Runner), () => fail(`runner ${name} provides no Runner`))
          )
        )
      ),
  };
};

export const pickAuth = async (chosen: string | undefined, graph?: PluginGraph) => {
  const registry = await readHostPlugins(graph);
  const { auths, settings } = registry;
  const listed = Object.keys(settings?.plugins ?? {}).filter(name => Object.hasOwn(auths, name));
  if (listed.length && graph?.fromRepo)
    return { problem: `auth in ${graph.dir}: a graph read from the repo cannot pick the studio's auth` };
  if (listed.length > 1) return { problem: `plugins lists more than one auth: ${listed.join(', ')}` };
  const name = chosen ?? listed[0] ?? process.env.AGENTGRAPH_AUTH ?? 'token';
  const problem = whyUnpicked('auth', name, auths, registry);
  if (problem) return { problem };
  return { name, settings: settings?.plugins?.[name], auth: auths[name]! };
};

const makeRunnerHost = (s: Pick<Settings, 'data' | 'cache' | 'image' | 'proxy' | 'pluginEnv'>) => ({
  data: s.data,
  env: s.pluginEnv,
  cache: s.cache,
  image: s.image ?? sandboxImage,
  direct: findLocalModelHosts(s.proxy.url),
});

const buildRunner = (
  name: string,
  graph: Parameters<typeof pickRunner>[1],
  host: PluginHost & RunnerHost,
  settings?: Record<string, unknown>
) =>
  Effect.gen(function* () {
    const picked = yield* Effect.promise(() => pickRunner(name, graph, settings));
    if ('problem' in picked) return yield* Effect.fail(new Error(picked.problem));
    return Context.get(yield* Layer.build(picked.runner(host)), Runner);
  });

export const makeRunner = (s: Settings) =>
  Effect.scoped(buildRunner(s.runner, findHostGraph(s), makeRunnerHost(s), s.plugins));

export const whyRunnerRefuses = (
  s: Pick<Settings, 'runner' | 'data' | 'image' | 'pluginEnv' | 'plugins'>,
  graph: Parameters<typeof pickRunner>[1],
  loaded: Graph
) =>
  s.runner === 'local'
    ? Effect.succeed(undefined)
    : Effect.scoped(
        buildRunner(s.runner, graph, { data: s.data, env: s.pluginEnv, image: loaded.image ?? sandboxImage }, s.plugins)
      ).pipe(
        Effect.map(runner => runner.whyRefused?.(loaded)),
        Effect.catch(e => Effect.succeed('detail' in e ? e.detail : e.message))
      );

export const pickTracker = async (name: string, graph?: PluginGraph, host?: Record<string, unknown>) => {
  if (!name) return { problem: 'name a tracker with AGENTGRAPH_TRACKER or set the App env' };
  const registry = await readHostPlugins(graph, host);
  const trackers = registry.trackers as Record<string, (host: PluginHost & TrackerHost) => TrackerSetup>;
  const problem = Object.hasOwn(registry.origins, name) && whyUnpicked('tracker', name, trackers, registry, graph);
  if (problem) return { problem };
  const watch = (plugin: string) => (Object.hasOwn(registry.watches, plugin) ? registry.watches[plugin] : undefined);
  if (Object.hasOwn(trackers, name)) return { plugin: name, tracker: trackers[name]!, watch: watch(name) };
  const dir = resolve(name);
  if (!existsSync(dir))
    return { problem: `no tracker plugin ${name} and no folder ${dir}; trackers: ${Object.keys(trackers).join(', ')}` };
  return { plugin: 'folder', tracker: trackers.folder!, watch: watch('folder'), dir };
};

export const makeTrackerSetup = async (
  s: Pick<Settings, 'repo' | 'studio' | 'data' | 'pluginEnv' | 'plugins' | 'graph' | 'tracker' | 'trackerDir'>
): Promise<TrackerSetup & Partial<Pick<ServedInstance, 'plugin' | 'watch' | 'dir'>>> => {
  const picked = await pickTracker(s.tracker, findHostGraph(s), s.plugins);
  if ('problem' in picked) throw new Error(picked.problem);
  const dir = picked.dir ?? s.trackerDir;
  const host = { data: s.data, env: s.pluginEnv };
  const setup = picked.tracker({ ...host, ...Struct.pick(s, ['repo', 'studio']), ...(dir && { dir }) });
  if (setup.origin.mirror && dir && dirname(setup.origin.mirror) !== dir)
    throw new Error(
      `tracker ${s.tracker} keeps its issues outside ${s.trackerDir}; an instance tracker wraps the folder it is given`
    );
  const { watch } = picked;
  return {
    ...setup,
    plugin: picked.plugin,
    ...(watch && { watch: more => watch({ ...host, ...more }) }),
    ...(dir && { dir }),
  };
};

const findLocalModelHosts = (url: string) =>
  Object.values(parseModelUrls(url))
    .flatMap(at => (URL.canParse(at) ? [new URL(at).hostname] : []))
    .filter(host => !host.includes('.') || host.endsWith('.internal'));

const rememberLast = <T>() => {
  let last: { key: string; value: T } | undefined;
  return (key: unknown[], make: () => T) => {
    const text = JSON.stringify(key);
    if (last?.key !== text) last = { key: text, value: make() };
    return last.value;
  };
};

export const makeProductionLayers = (setup?: TrackerSetup) => {
  const places = rememberLast<ReturnType<typeof makeTrackerSetup>>();
  const runners = rememberLast<ReturnType<typeof pickRunner>>();
  return (s: Settings & { passed: Effect.Success<typeof passed> }): Layer.Layer<Services> => {
    const current = places([s.repo, s.studio, s.graph, s.tracker, s.trackerDir, s.pluginEnv, s.plugins], () =>
      setup ? Promise.resolve(setup) : makeTrackerSetup(s)
    );
    const runner = runners([s.runner, s.graph, s.plugins], () => pickRunner(s.runner, findHostGraph(s), s.plugins));
    return Layer.unwrap(
      Effect.gen(function* () {
        const { layer: tracker, origin } = yield* Effect.promise(() => current);
        const found = yield* Effect.promise(() => runner);
        if ('problem' in found) return yield* Effect.die(new Error(found.problem));
        const sandbox = makeSandbox({ data: s.data, ...origin }).pipe(
          Layer.provide(Layer.orDie(found.runner(makeRunnerHost(s))))
        );
        const config = yield* readHarnessFile(s).pipe(
          Effect.catch(e =>
            Effect.as(Effect.logError('harness settings failed; sessions cannot start', e), {
              harnesses: [],
            } as HarnessSettings)
          )
        );
        return Layer.mergeAll(
          tracker(s.trust),
          fileStore(s.data, s.checkLogs),
          harnessSession({
            ...Struct.pick(s, ['data', 'proxy', 'passed', 'prices']),
            ...Struct.pick(config, ['harnesses', 'providers', 'provider']),
          }).pipe(Layer.provideMerge(sandbox))
        );
      })
    );
  };
};
