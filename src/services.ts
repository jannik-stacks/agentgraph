import { dirname, resolve } from 'node:path';
import { Config, ConfigProvider, Effect, Layer, Option, Redacted, Schema, Struct } from 'effect';
import { makeSubjectsLayer, ReadSubject, ReadTracker, Subjects } from './subjects.ts';
import { makeRequestError } from './command.ts';
import type { RunnerCheckout } from './runner.ts';
import { runRunnerCall } from './plugins/runners/serve.ts';
import { startRunOutput } from './output.ts';
import { CheckLogin, type PluginRequest, RunCommand, ReplayCommand } from './requests.ts';
import type { Rpc } from 'effect/rpc';
import {
  type HarnessSettings,
  harnessChoice,
  harnessSession,
  readConfigFile,
  readConfiguredGraph,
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
  readPlugins,
  type RunnerHost,
} from './plugin.ts';
import { readPluginEnv } from './read.ts';
import { makeSandbox } from './sandbox.ts';
import { sandboxImage } from './exec.ts';
import { readPricesPath } from './prices.ts';
import { checkLogs, fileStore } from './store.ts';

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
  trackerDir: Config.String('AGENTGRAPH_TRACKER_DIR').pipe(Config.withDefault('')),
});

export type Settings = Effect.Success<typeof readAllSettings>;

export const readAllSettings = Effect.gen(function* () {
  const s = yield* readSettings;
  const registry = yield* Effect.tryPromise({
    try: () => readConfiguredPlugins(s.config),
    catch: e => e as Error,
  });
  const { env } = registry;
  const pluginEnv = yield* readPluginEnv(Object.values(env).flat());
  const tracker = registry.handlers.get(ReadSubject._tag)?.plugin ?? '';
  return { ...s, tracker, trackerEnv: env[tracker] ?? [], pluginEnv };
});

export const settings = Effect.flatMap(readAllSettings, s => Effect.map(passed, p => ({ ...s, passed: p })));

export const makeRunnerCall =
  <P>(run: (payload: P, signal: AbortSignal) => Promise<unknown>) =>
  (checkout: RunnerCheckout) =>
  (payload: P, signal: AbortSignal) =>
    Promise.resolve(runRunnerCall(checkout, signal, () => run(payload, signal) as Promise<AsyncIterable<unknown>>));

export const readConfiguredPlugins = async (config: string, picks?: Partial<ReturnType<typeof readPicks>>) =>
  readPlugins((await Effect.runPromise(readConfigFile(config))).plugins, undefined, {
    picks: { ...readPicks(process.env), ...picks },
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
  return {
    run: (h: PluginHost) =>
      makeRunnerCall((payload: Rpc.Payload<typeof RunCommand>, signal) =>
        registry.openRequests('engine', h, signal).call(RunCommand, payload)
      ),
    readOutput: (h: PluginHost) =>
      makeRunnerCall((payload: Rpc.Payload<typeof ReplayCommand>, signal) =>
        registry.openRequests('engine', h, signal).call(ReplayCommand, payload)
      ),
    runner: (host: PluginHost & RunnerHost) => plugin(host).pipe(Effect.mapError(makeRequestError(`runner ${name}`))),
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
      registry.openRequests('engine', h).call(CheckLogin, {
        url: url.href,
        headers: Object.fromEntries(Object.entries(headers).flatMap(([key, value]) => (value ? [[key, value]] : []))),
        ...(form && { form: Object.fromEntries(form) }),
      }) as Promise<AuthResult>;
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
    return yield* picked.runner(host);
  });

export const makeRunner = (s: Settings) => Effect.scoped(buildRunner(s.runner, s.config, makeRunnerHost(s)));

export const whyRunnerRefuses = (
  s: Pick<Settings, 'runner' | 'data' | 'image' | 'pluginEnv' | 'config'>,
  loaded: Graph
) =>
  s.runner === 'local'
    ? Effect.succeed(undefined)
    : buildRunner(s.runner, s.config, { data: s.data, env: s.pluginEnv, image: loaded.image ?? sandboxImage }).pipe(
        Effect.map(runner => runner.whyRefused?.(loaded)),
        Effect.catch(e => Effect.succeed('detail' in e ? e.detail : e.message)),
        Effect.scoped
      );

export const makeTrackerSetup = async (
  s: Pick<Settings, 'repo' | 'studio' | 'data' | 'pluginEnv' | 'config' | 'trackerDir'> &
    Partial<Pick<Settings, 'graph' | 'harness' | 'provider'>>,
  signal?: AbortSignal
) => {
  const registry = s.graph
    ? (await Effect.runPromise(readConfiguredGraph(s.graph, { harness: '', provider: '', ...s }))).registry
    : await readConfiguredPlugins(s.config);
  const plugin = registry.handlers.get(ReadSubject._tag)?.plugin;
  if (!plugin) throw new Error('the plugin list has no tracker');
  const dir = s.trackerDir;
  const host = { data: s.data, env: s.pluginEnv, ...(signal && { signal }) };
  const binding = { plugin, ...(dir && { dir }) };
  const handles = (request: PluginRequest) => registry.handlers.has(request._tag);
  const makeLayer = (studio: string, trust?: readonly string[], as?: string) => {
    const tracker = { ...binding, ...(trust && { trust }), ...(as && { as }), ...(studio && { studio }) };
    return makeSubjectsLayer(
      tracker,
      (subject, operation) =>
        registry.openRequests('engine', { ...host, repo: s.repo, tracker }, signal, subject, operation),
      handles
    );
  };
  const read = await Effect.runPromise(
    Effect.flatMap(Subjects, x => x.send(ReadTracker, undefined)).pipe(Effect.provide(makeLayer('')))
  );
  if (read.mirror && dir && dirname(read.mirror) !== dir)
    throw new Error(`tracker ${plugin} keeps its issues outside ${dir}; it wraps the folder it is given`);
  return {
    ...read,
    binding,
    layer: (trust?: readonly string[], as?: string) =>
      makeLayer(read.links ? s.studio : '', trust, read.local ? as : undefined),
    instancesChanged: Object.fromEntries(
      Object.entries(registry.instancesChanged).map(([plugin, hook]) => [
        plugin,
        (more: Pick<Parameters<typeof hook>[0], 'instances'>) => hook({ ...host, ...more }),
      ])
    ),
    tracker: plugin,
    close: registry.close,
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
  return (s: Settings & { passed: Effect.Success<typeof passed> }, registry: Pick<Registry, 'openRequests'>) => {
    const current =
      setup || s.tracker
        ? places([s.repo, s.studio, s.config, s.graph, s.trackerDir, s.pluginEnv], () =>
            setup ? Promise.resolve(setup) : makeTrackerSetup(s)
          )
        : Promise.resolve(undefined);
    const runner = runners([s.runner, s.config], () => pickRunner(s.runner, s.config));
    return Layer.unwrap(
      Effect.gen(function* () {
        const tracker = yield* Effect.promise(() => current);
        const found = yield* Effect.promise(() => runner);
        if ('problem' in found) return yield* Effect.die(new Error(found.problem));
        const host = { data: s.data, env: s.pluginEnv, repo: s.repo, ...(tracker && { tracker: tracker.binding }) };
        const sandbox = makeSandbox({
          openRequests: signal => registry.openRequests('engine', host, signal),
          run: found.run({ data: s.data, env: s.pluginEnv }),
          readOutput: found.readOutput({ data: s.data, env: s.pluginEnv }),
          publish: (checkout, dir) =>
            startRunOutput(s.data, (session, after, signal) =>
              found.readOutput({ data: s.data, env: s.pluginEnv })(checkout)({ dir, session, after }, signal)
            ),
          runner: yield* Effect.orDie(found.runner(makeRunnerHost(s))),
        });
        const config = yield* readHarnessFile(s).pipe(
          Effect.catch(e =>
            Effect.as(Effect.logError('harness settings failed; sessions cannot start', e), {
              harnesses: [],
              plugins: [],
            } as HarnessSettings)
          )
        );
        const base = Layer.mergeAll(
          fileStore(s.data, s.checkLogs),
          harnessSession({
            ...Struct.pick(s, ['data', 'proxy', 'passed', 'prices']),
            ...Struct.pick(config, ['harnesses', 'providers', 'provider']),
          }).pipe(Layer.provideMerge(sandbox))
        );
        return tracker ? Layer.merge(base, tracker.layer(s.trust)) : base;
      })
    );
  };
};
