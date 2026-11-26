import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { ConfigProvider, Effect, identity, Layer } from 'effect';
import { runInstruction, type Instruction } from './run/instruction.ts';
import { issueDebounceMs, syncIssue } from './run/sync.ts';
import { syncTracker, type makeDrivePool } from './run/pool.ts';
import { scanIssuesAndRunningRuns, scanTrackerEvents } from './run/scan.ts';
import { Tracker, isBotLogin } from './tracker.ts';
import { makeEnvProvider, splitNames, readConfiguredGraph } from './harnesses.ts';
import { readRealPath } from './instance.ts';
import type { Instance } from './settings.ts';
import type { Graph } from './folder.ts';
import { makeProductionLayers, type makeTrackerSetup, readTrackerName, settings, type Settings } from './services.ts';
import { Store } from './store.ts';
import { LockHeldError } from './owner.ts';
import { parseLabels, writeRunLabels } from './labels.ts';
import { slotsRef, type Services } from './run/execute.ts';
import { type Run, type RunRecord, StoreError } from './types.ts';

export const secretSettings = ['AGENTGRAPH_APP_KEY', 'AGENTGRAPH_PROXY_KEYS'];
const readText = (file: string) => readFile(file.replace(/^~(?=\/|$)/, homedir()), 'utf8');

export const readEnvFile = async (file: string | undefined): Promise<Record<string, string>> =>
  file ? (parseEnv(await readText(file)) as Record<string, string>) : {};

const instanceSettings = [
  'AGENTGRAPH_APP_ENV',
  'AGENTGRAPH_APP_ID',
  'AGENTGRAPH_APP_KEY',
  'AGENTGRAPH_APP_KEY_FILE',
  'AGENTGRAPH_TRACKER',
  'AGENTGRAPH_REPO',
  'AGENTGRAPH_TRUST',
  'AGENTGRAPH_DIR',
  'AGENTGRAPH_PROVIDER',
];

type Vars = Record<string, string | undefined>;

export const removeShellSettings = (instances: number) => {
  const ignored = instances > 1 ? instanceSettings.filter(name => process.env[name] !== undefined) : [];
  for (const name of ignored) delete process.env[name];
  if (ignored.length)
    console.error(
      `several instances: ignoring ${ignored.join(', ')} from the shell; set them in each instance's env file or instance.yaml`
    );
};

export const readEngineEnv = async (layers: Vars[]): Promise<Record<string, string>> => {
  const expanded: Vars[] = [];
  for (const vars of layers) expanded.push(vars, await readEnvFile(vars.AGENTGRAPH_APP_ENV));
  const merged: Record<string, string> = {};
  for (const vars of expanded)
    for (const [name, value] of Object.entries(vars)) if (value !== undefined) merged[name] = value;
  for (const name of [...secretSettings, ...splitNames(merged.AGENTGRAPH_SESSION_ENV ?? '')]) {
    const file = expanded.findLast(vars => vars[name] ?? vars[`${name}_FILE`])?.[`${name}_FILE`];
    if (file) merged[name] = await readText(file);
  }
  return merged;
};

const readInstanceVars = (i: Partial<Instance>): Vars => ({
  AGENTGRAPH_REPO: i.repo,
  AGENTGRAPH_TRUST: i.trust?.join(','),
  AGENTGRAPH_IMAGE: i.image,
  AGENTGRAPH_PROVIDER: i.provider,
  AGENTGRAPH_TRACKER: i.trackerName,
  AGENTGRAPH_RUNNER: i.runner,
  AGENTGRAPH_DIR: i.graph,
});

export const readInstanceEnv = async (
  instance?: Partial<Instance>,
  choice: Partial<Record<'config' | 'provider' | 'harness', string | undefined>> = {},
  defaults: Record<string, string> = {},
  flags: Record<string, string> = {}
) => {
  const file = instance?.dir && join(dirname(instance.dir), 'config.ts');
  const env = await readEngineEnv([
    { ...(file && existsSync(file) && { AGENTGRAPH_CONFIG: file }), ...defaults },
    process.env,
    instance ? readInstanceVars(instance) : {},
    await readEnvFile(instance?.env),
    flags,
  ]);
  if (instance)
    Object.assign(env, {
      AGENTGRAPH_REPO: env.AGENTGRAPH_REPO ?? '',
      ...(env.AGENTGRAPH_TRUST === undefined && instance.owner !== undefined && { AGENTGRAPH_TRUST: instance.owner }),
      AGENTGRAPH_TRACKER_DIR: instance.tracker ?? '',
      ...(instance.data && { AGENTGRAPH_DATA: instance.data }),
      ...(env.AGENTGRAPH_STUDIO_URL &&
        instance.dir && {
          AGENTGRAPH_STUDIO_URL: `${env.AGENTGRAPH_STUDIO_URL.replace(/\/+$/, '')}/${basename(instance.dir)}`,
        }),
    });
  const named = await Effect.runPromise(
    readTrackerName.pipe(Effect.provideService(ConfigProvider.ConfigProvider, makeEnvProvider(env)))
  );
  env.AGENTGRAPH_TRACKER = named || (instance ? 'folder' : '');
  const names = {
    config: 'AGENTGRAPH_CONFIG',
    provider: 'AGENTGRAPH_PROVIDER',
    harness: 'AGENTGRAPH_HARNESS',
  } as const;
  for (const [key, value] of Object.entries(choice)) if (value) env[names[key as keyof typeof names]] = value;
  return { env, config: makeEnvProvider(env) };
};

export const writeTriggeringIssue = async (
  graph: Graph,
  tracker: Layer.Layer<Tracker>,
  text: string,
  author: string,
  workflow?: string,
  more: string[] = []
): Promise<number> => {
  const labelled = Object.values(graph.workflows).flatMap(w =>
    w.on.issues?.label ? [[w.name, w.on.issues.label]] : []
  );
  const picked = labelled.filter(([name]) => (workflow ?? name) === name);
  const label = picked.length === 1 ? picked[0]![1]! : undefined;
  if (!label)
    throw new Error(`name one workflow with a label: --workflow ${picked.map(([name]) => name).join('|') || '<name>'}`);
  if (labelled.filter(([, l]) => l === label).length > 1) throw new Error(`${label} starts more than one workflow`);
  if (isBotLogin(author) || (graph.trust && !graph.trust.includes(author)))
    throw new Error(`${author} may not start runs on this graph`);
  const [title = '', ...body] = text.split('\n');
  const applied = await Effect.runPromise(
    Effect.flatMap(Tracker, t =>
      t.apply(0, {
        kind: 'issue',
        ...(graph.milestone !== undefined && { milestone: graph.milestone }),
        title,
        body: body.join('\n').trim(),
        labels: [...new Set([label, ...more])],
      })
    ).pipe(Effect.provide(tracker))
  );
  if (!applied.ok || !applied.id) throw new Error(applied.reason ?? 'tracker did not return an issue number');
  return Number(applied.id);
};

export const findTemporaryPaths = (data: string): string[] => {
  const temps = [...new Set(['/tmp', tmpdir()].flatMap(d => [resolve(d), readRealPath(d)]))];
  return [data, join(data, 'mirror.git')].filter(p =>
    [resolve(p), readRealPath(p)].some(at => temps.some(t => at === t || at.startsWith(t + sep)))
  );
};

const warnTemporary = (data: string) =>
  Effect.forEach(findTemporaryPaths(data), p => Effect.logWarning(`${p} is under a temp dir, which the OS may empty`));

const failLoopLock = (error: unknown): never => {
  const cause = error instanceof StoreError ? error.cause : undefined;
  throw cause instanceof LockHeldError ? cause : error;
};

export const start = (
  one: {
    graph: string;
    issue: number | 'all';
    data: string;
    instruction?: Instruction;
    meta?: Run['meta'];
    labels?: ReturnType<typeof parseLabels>;
    marked?: true;
    base?: string;
    instance?: Instance;
    setup?: Awaited<ReturnType<typeof readInstanceEnv>> & {
      tracker: Awaited<ReturnType<typeof makeTrackerSetup>>;
    };
    choice?: Parameters<typeof readInstanceEnv>[1];
    pool?: ReturnType<typeof makeDrivePool>;
    slots?: typeof slotsRef.Service;
    poll?: true;
  },
  services: (s: Settings) => Layer.Layer<Services> = makeProductionLayers(one.setup?.tracker),
  defaults: Record<string, string> = {},
  signal?: AbortSignal
): Promise<RunRecord[]> => {
  const provided = <A, E, R>(effect: Effect.Effect<A, E, R>, graph?: Graph) =>
    Effect.provide(
      effect,
      Layer.unwrap(
        Effect.map(settings, s =>
          services(
            graph
              ? {
                  ...s,
                  repo: graph.repo,
                  trust: graph.trust,
                  image: graph.image ?? s.image,
                }
              : s
          )
        )
      )
    );
  const program = Effect.gen(function* () {
    const scope = one.setup ?? (yield* Effect.tryPromise(() => readInstanceEnv(one.instance, one.choice, defaults)));
    const graph = yield* readConfiguredGraph(one.graph, one.instance, {
      ...(one.base !== undefined && { base: one.base }),
    }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, scope.config));
    const config = makeEnvProvider({
      AGENTGRAPH_REPO: graph.repo,
      AGENTGRAPH_DIR: one.graph,
      AGENTGRAPH_DATA: one.data,
    }).pipe(ConfigProvider.orElse(scope.config));
    yield* warnTemporary(one.data);
    const labels = parseLabels(one.labels ?? {});
    const look = (fork?: Parameters<typeof syncIssue>[5]) => {
      const { pool } = one;
      const driven = one.instruction
        ? runInstruction(graph, one.instruction, one.meta)
        : one.poll && pool
          ? scanTrackerEvents(graph, pool.cursor, fork, pool.gates, pool.due).pipe(
              Effect.map(next => ((pool.cursor = next), []))
            )
          : one.issue === 'all'
            ? scanIssuesAndRunningRuns(
                graph,
                pool && one.setup?.tracker.debounce ? issueDebounceMs : 0,
                one.meta,
                fork,
                pool?.gates
              )
            : syncIssue(graph, one.issue, one.marked, 0, one.meta, fork);
      return provided(
        !Object.keys(labels).length
          ? driven
          : Effect.updateService(driven, Store, store => ({
              ...store,
              put: run =>
                Effect.andThen(
                  Effect.flatMap(store.get(run.id), was =>
                    was ? Effect.void : writeRunLabels(one.data, run.id, labels)
                  ),
                  store.put(run)
                ),
            })),
        graph
      ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, config));
    };
    return yield* one.pool ? syncTracker(one.pool, look) : look();
  });
  return Effect.runPromise(
    program.pipe(
      one.slots ? Effect.provideService(slotsRef, one.slots) : identity,
      one.instance ? Effect.annotateLogs('instance', basename(one.instance.dir)) : identity
    ),
    { signal }
  ).catch(failLoopLock);
};
