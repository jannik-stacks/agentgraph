import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Config, ConfigProvider, Context, Effect, Layer, Option, Redacted, Schema, Struct } from 'effect';
import type { Tracker, TrackerSetup } from './tracker.ts';
import { makeSubjectsLayer, type Subjects } from './subjects.ts';
import type { RunCommandCall } from './command.ts';
import { CheckLogin, RunCommand } from './requests.ts';
import { makeSandbox } from './mirror.ts';
import {
  type HarnessSettings,
  harnessChoice,
  harnessSession,
  readConfigFile,
  readHarnessFile,
  makeEnvProvider,
  parseModelUrls,
  splitNames,
} from './harnesses.ts';
import { type Graph } from './folder.ts';
import {
  type AuthRequest,
  type AuthResult,
  type PluginHost,
  readDataDir,
  readPicks,
  readPluginEnv,
  readPlugins,
  type RunnerHost,
  type TrackerHost,
} from './plugin.ts';
import { Runner, sandboxImage } from './sandbox.ts';
import { SandboxError } from './types.ts';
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
};

export const readHostSettings = async (flags: { data?: string | undefined }) => {
  const s = await Effect.runPromise(
    Config.all(hostSettings).pipe(Effect.provideService(ConfigProvider.ConfigProvider, makeEnvProvider()))
  );
  return { ...s, data: resolve(flags.data ?? s.data) };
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
  tracker: Config.String('AGENTGRAPH_TRACKER').pipe(Config.withDefault('')),
  trackerDir: Config.String('AGENTGRAPH_TRACKER_DIR').pipe(Config.withDefault('')),
});

export type Settings = Effect.Success<typeof readAllSettings>;

export const readAllSettings = Effect.gen(function* () {
  const s = yield* readSettings;
  const { env, trackers } = yield* Effect.tryPromise({
    try: () => readConfiguredPlugins(s.config),
    catch: e => e as Error,
  });
  const pluginEnv = yield* readPluginEnv(Object.values(env).flat());
  const inferred = Object.keys(trackers).find(name => env[name]!.some(variable => pluginEnv[variable]));
  return { ...s, tracker: s.tracker || (inferred ?? ''), pluginEnv };
});

export const settings = Effect.flatMap(readAllSettings, s => Effect.map(passed, p => ({ ...s, passed: p })));

export const readConfiguredPlugins = async (config: string, picks?: Partial<ReturnType<typeof readPicks>>) =>
  readPlugins((await Effect.runPromise(readConfigFile(config))).plugins, undefined, undefined, {
    ...readPicks(process.env),
    ...picks,
  });

type Registry = Awaited<ReturnType<typeof readConfiguredPlugins>>;

const whyUnpicked = (kind: string, name: string, request: keyof ReturnType<typeof readPicks>, registry: Registry) =>
  registry.handlers.get(request)?.plugin === name
    ? undefined
    : `no ${kind} plugin ${name}; ${kind}s: ${registry.offered[request]?.join(', ') ?? ''}`;

const pickRunner = async (name: string, config: string) => {
  const registry = await readConfiguredPlugins(config, { 'command.run': name });
  const problem = whyUnpicked('runner', name, 'command.run', registry);
  const plugin = registry.runners[name];
  if (problem || !plugin) return { problem: problem ?? `plugin ${name} handles command.run but opens no workspace` };
  const fail = (detail: string) => new SandboxError({ reason: 'infra', detail });
  return {
    run:
      (h: PluginHost): RunCommandCall =>
      (payload, signal) =>
        registry.openRequests('engine', h, signal).need(RunCommand._tag, payload, RunCommand),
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

export const pickAuth = async (chosen: string | undefined, config: string) => {
  const name = chosen ?? readPicks(process.env)['login.check'];
  const registry = await readConfiguredPlugins(config, { 'login.check': name });
  const problem = whyUnpicked('auth', name, 'login.check', registry);
  if (problem) return { problem };
  const auth =
    (h: PluginHost) =>
    ({ url, headers, form }: AuthRequest) =>
      registry.openRequests('engine', h).need(
        CheckLogin._tag,
        {
          url: url.href,
          headers: Object.fromEntries(Object.entries(headers).flatMap(([key, value]) => (value ? [[key, value]] : []))),
          ...(form && { form: Object.fromEntries(form) }),
        },
        CheckLogin
      ) as Promise<AuthResult>;
  return { name, auth };
};

const makeRunnerHost = (s: Pick<Settings, 'data' | 'cache' | 'image' | 'proxy' | 'pluginEnv'>) => ({
  data: s.data,
  env: s.pluginEnv,
  cache: s.cache,
  image: s.image ?? sandboxImage,
  direct: findLocalModelHosts(s.proxy.url),
});

const buildRunner = (name: string, config: string, host: PluginHost & RunnerHost) =>
  Effect.gen(function* () {
    const picked = yield* Effect.promise(() => pickRunner(name, config));
    if ('problem' in picked) return yield* Effect.fail(new Error(picked.problem));
    return Context.get(yield* Layer.build(picked.runner(host)), Runner);
  });

export const makeRunner = (s: Settings) => Effect.scoped(buildRunner(s.runner, s.config, makeRunnerHost(s)));

export const whyRunnerRefuses = (
  s: Pick<Settings, 'runner' | 'data' | 'image' | 'pluginEnv' | 'config'>,
  loaded: Graph
) =>
  s.runner === 'local'
    ? Effect.succeed(undefined)
    : Effect.scoped(
        buildRunner(s.runner, s.config, { data: s.data, env: s.pluginEnv, image: loaded.image ?? sandboxImage })
      ).pipe(
        Effect.map(runner => runner.whyRefused?.(loaded)),
        Effect.catch(e => Effect.succeed('detail' in e ? e.detail : e.message))
      );

export const pickTracker = async (name: string, config: string) => {
  if (!name) return { problem: 'name a tracker with AGENTGRAPH_TRACKER or set the App env' };
  const registry = await readConfiguredPlugins(config);
  const trackers = registry.trackers as Record<string, (host: PluginHost & TrackerHost) => TrackerSetup>;
  const watches = (tracker: string) =>
    Object.entries(registry.watches).filter(([plugin]) => plugin === tracker || !Object.hasOwn(trackers, plugin));
  if (Object.hasOwn(trackers, name))
    return { plugin: name, tracker: trackers[name]!, watches: watches(name), registry };
  const dir = resolve(name);
  if (!existsSync(dir))
    return { problem: `no tracker plugin ${name} and no folder ${dir}; trackers: ${Object.keys(trackers).join(', ')}` };
  return { plugin: 'folder', tracker: trackers.folder!, watches: watches('folder'), dir, registry };
};

export const makeTrackerSetup = async (
  s: Pick<Settings, 'repo' | 'studio' | 'data' | 'pluginEnv' | 'config' | 'tracker' | 'trackerDir'>
): Promise<TrackerSetup<Tracker | Subjects> & Partial<Pick<ServedInstance, 'watches' | 'dir' | 'tracker'>>> => {
  const picked = await pickTracker(s.tracker, s.config);
  if ('problem' in picked) throw new Error(picked.problem);
  const dir = picked.dir ?? s.trackerDir;
  const host = { data: s.data, env: s.pluginEnv };
  const setup = picked.tracker({ ...host, ...Struct.pick(s, ['repo', 'studio']), ...(dir && { dir }) });
  if (setup.origin.mirror && dir && dirname(setup.origin.mirror) !== dir)
    throw new Error(
      `tracker ${s.tracker} keeps its issues outside ${s.trackerDir}; an instance tracker wraps the folder it is given`
    );
  const reads = (trust?: readonly string[], as?: string) => {
    const tracker = {
      plugin: picked.plugin,
      ...(dir && { dir }),
      ...(trust && { trust }),
      ...(as && { as }),
      ...(s.studio && { studio: s.studio }),
    };
    return makeSubjectsLayer(
      tracker,
      (subject, operation) =>
        picked.registry.openRequests('engine', { ...host, repo: s.repo, tracker }, undefined, subject, operation),
      request => picked.registry.handlers.has(`${picked.plugin}/${request._tag}`)
    );
  };
  const { layer, writeAs, ...rest } = setup;
  return {
    ...rest,
    layer: trust => Layer.merge(layer(trust), reads(trust)),
    ...(writeAs && { writeAs: (as, trust) => Layer.merge(writeAs(as, trust), reads(trust, as)) }),
    watches: Object.fromEntries(picked.watches.map(([plugin, watch]) => [plugin, more => watch({ ...host, ...more })])),
    tracker: picked.plugin,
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

export const makeProductionLayers = (setup?: Awaited<ReturnType<typeof makeTrackerSetup>>) => {
  const places = rememberLast<ReturnType<typeof makeTrackerSetup>>();
  const runners = rememberLast<ReturnType<typeof pickRunner>>();
  return (s: Settings & { passed: Effect.Success<typeof passed> }): Layer.Layer<Services> => {
    const current = places([s.repo, s.studio, s.config, s.tracker, s.trackerDir, s.pluginEnv], () =>
      setup ? Promise.resolve(setup) : makeTrackerSetup(s)
    );
    const runner = runners([s.runner, s.config], () => pickRunner(s.runner, s.config));
    return Layer.unwrap(
      Effect.gen(function* () {
        const { layer: tracker, origin } = yield* Effect.promise(() => current);
        const found = yield* Effect.promise(() => runner);
        if ('problem' in found) return yield* Effect.die(new Error(found.problem));
        const sandbox = makeSandbox({
          data: s.data,
          ...origin,
          run: found.run({ data: s.data, env: s.pluginEnv }),
        }).pipe(Layer.provide(Layer.orDie(found.runner(makeRunnerHost(s)))));
        const config = yield* readHarnessFile(s).pipe(
          Effect.catch(e =>
            Effect.as(Effect.logError('harness settings failed; sessions cannot start', e), {
              harnesses: [],
              plugins: [],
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
