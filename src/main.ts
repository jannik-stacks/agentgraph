import { readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { ConfigProvider, Effect, identity, Layer, Struct } from 'effect';
import { runGatedInstruction, runInstruction, type Instruction } from './run/instruction.ts';
import { syncIssue, type DriveFork } from './run/sync.ts';
import { syncTracker, type makeDrivePool } from './run/pool.ts';
import { scanInbox, scanIssuesAndRunningRuns } from './run/scan.ts';
import { pickTriggerSettings } from './run/events.ts';
import { readSubjectEvents } from './subjects.ts';
import { makeEnvProvider, splitNames, readConfiguredGraph } from './harnesses.ts';
import { readRealPath } from './instance.ts';
import type { Instance } from './settings.ts';
import type { Graph } from './folder.ts';
import { makeProductionLayers, type makeTrackerSetup, passed, readAllSettings } from './services.ts';
import { Store } from './store.ts';
import { LockHeldError } from './owner.ts';
import { parseLabels, writeRunLabels } from './labels.ts';
import { slotsRef } from './run/execute.ts';
import { type Run, type RunRecord, StoreError } from './types.ts';

const secretSettings = ['AGENTGRAPH_APP_KEY', 'AGENTGRAPH_PROXY_KEYS'];
const readText = (file: string) => readFile(file.replace(/^~(?=\/|$)/, homedir()), 'utf8');

export const readEnvFile = async (file: string | undefined): Promise<Record<string, string>> =>
  file ? (parseEnv(await readText(file)) as Record<string, string>) : {};

const instanceSettings = [
  'AGENTGRAPH_APP_ENV',
  'AGENTGRAPH_APP_ID',
  'AGENTGRAPH_APP_KEY',
  'AGENTGRAPH_APP_KEY_FILE',
  'AGENTGRAPH_TRACKER_DIR',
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
  const merged: Record<string, string> = Object.assign(
    {},
    ...expanded.map(vars => Object.fromEntries(Object.entries(vars).filter(([, value]) => value !== undefined)))
  );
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
  AGENTGRAPH_RUNNER: i.runner,
  AGENTGRAPH_DIR: i.graph,
});

export const readInstanceEnv = async (
  instance?: Partial<Instance>,
  choice: Partial<Record<'config' | 'provider' | 'harness', string | undefined>> = {},
  defaults: Record<string, string> = {},
  flags: Record<string, string> = {}
) => {
  const env = await readEngineEnv([
    defaults,
    process.env,
    instance ? readInstanceVars(instance) : {},
    await readEnvFile(instance?.env),
    flags,
  ]);
  if (instance)
    Object.assign(env, {
      AGENTGRAPH_REPO: env.AGENTGRAPH_REPO ?? '',
      ...(env.AGENTGRAPH_TRUST === undefined && instance.owner !== undefined && { AGENTGRAPH_TRUST: instance.owner }),
      ...(instance.data && { AGENTGRAPH_DATA: instance.data }),
      ...(env.AGENTGRAPH_STUDIO_URL &&
        instance.dir && {
          AGENTGRAPH_STUDIO_URL: `${env.AGENTGRAPH_STUDIO_URL.replace(/\/+$/, '')}/${basename(instance.dir)}`,
        }),
    });
  for (const [key, value] of Object.entries(choice)) if (value) env[`AGENTGRAPH_${key.toUpperCase()}`] = value;
  const settings = await readAllSettings.pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, makeEnvProvider({ AGENTGRAPH_REPO: '', ...env })),
    Effect.runPromise
  );
  if (instance?.tracker && !settings.trackerDir && settings.trackerEnv.includes('AGENTGRAPH_TRACKER_DIR'))
    env.AGENTGRAPH_TRACKER_DIR = settings.trackerDir = instance.tracker;
  return { env, config: makeEnvProvider(env), settings };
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

export const readTrackerEvents = (
  setup: Awaited<ReturnType<typeof makeTrackerSetup>>,
  graph: Graph,
  config: ConfigProvider.ConfigProvider,
  since: string
) =>
  Effect.runPromise(
    readSubjectEvents(since, pickTriggerSettings(graph)).pipe(
      Effect.provide(setup.layer(graph.trust)),
      Effect.provideService(ConfigProvider.ConfigProvider, config)
    )
  );

export const start = (
  one: {
    graph: string;
    issue: number | 'all';
    data: string;
    instruction?: Instruction;
    queue?: boolean;
    meta?: Run['meta'];
    labels?: ReturnType<typeof parseLabels>;
    marked?: true;
    base?: string;
    instance?: Instance;
    setup: Awaited<ReturnType<typeof readInstanceEnv>> & {
      tracker: Awaited<ReturnType<typeof makeTrackerSetup>>;
    };
    pool?: ReturnType<typeof makeDrivePool>;
    slots?: typeof slotsRef.Service;
    poll?: true;
  },
  services: ReturnType<typeof makeProductionLayers> = makeProductionLayers(one.setup.tracker),
  signal?: AbortSignal
): Promise<RunRecord[]> => {
  const program = Effect.gen(function* () {
    const scope = one.setup;
    const graph = yield* readConfiguredGraph(one.graph, scope.settings, one.instance, {
      ...(one.base !== undefined && { base: one.base }),
    });
    const config = makeEnvProvider({
      AGENTGRAPH_REPO: graph.repo,
      AGENTGRAPH_DIR: one.graph,
      AGENTGRAPH_DATA: one.data,
    }).pipe(ConfigProvider.orElse(scope.config));
    const configured = {
      ...scope.settings,
      ...Struct.pick(graph, ['repo', 'trust', 'image']),
      graph: one.graph,
      data: one.data,
    };
    yield* warnTemporary(one.data);
    const labels = parseLabels(one.labels ?? {});
    const look = (fork?: DriveFork) => {
      const { pool } = one;
      const driven = one.instruction
        ? pool
          ? runGatedInstruction(graph, one.instruction, pool.gates, one.meta, one.queue)
          : runInstruction(graph, one.instruction, one.meta, one.queue)
        : one.poll && pool
          ? Effect.as(scanInbox(graph, one.data, fork, pool.gates), [])
          : one.issue === 'all'
            ? scanIssuesAndRunningRuns(graph, one.meta, fork, pool?.gates)
            : syncIssue(graph, { issue: one.issue, marked: one.marked, meta: one.meta, fork });
      return Effect.provide(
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
        Layer.unwrap(Effect.map(passed, passed => services({ ...configured, passed })))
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
