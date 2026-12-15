#!/usr/bin/env node
import { type Instruction, isRunOn, makeSubject, readIssueNumber, type Subject } from '../src/event.ts';
import { randomUUID } from 'node:crypto';
import type { Instance } from '../src/settings.ts';
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigProvider, Effect, Fiber, type Layer, Schedule, Schema, Stream } from 'effect';
import { readArgs } from './cli.ts';
import { makeInstanceHost, readEngineErrors, runLocalActions } from '../src/engine.ts';
import { PullExport, runPullRequest } from '../src/plugins/pulls.ts';
import { makeDrivePool } from '../src/run/pool.ts';
import { makeSlots } from '../src/run/execute.ts';
import type { Graph } from '../src/folder.ts';
import { engine, type PluginRequest } from '../src/requests.ts';
import { ReadTrackerNotes } from '../src/plugins/subjects/catalog.ts';
import { Subjects } from '../src/subjects.ts';
import { readHarnessFile, readConfiguredGraph, splitNames, type Provider } from '../src/harnesses.ts';
import {
  ensureBase,
  ensureInstanceGraph,
  ensureInstance,
  findInstances,
  readInstance,
  readPickedInstance,
  readRealPath,
  findRepo,
} from '../src/instance.ts';
import {
  formatGraphName,
  readInstanceVerbs,
  whyGraphUncommitted,
  writeImportedRun,
  writeInstanceProvider,
} from './instance.ts';
import { parseJson } from '../src/read.ts';
import { removeShellSettings, readInstanceEnv, start } from '../src/main.ts';
import { findServedInstance, useFallback, type ServedInstance } from '../src/run/served.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { createLoopLock, LockHeldError, readLoopHolder } from '../src/owner.ts';
import { findRunsWaitingOnPeople, formatInstanceFlags, formatShellWord } from '../src/status.ts';
import { formatNextSteps } from '../src/plugins/next.ts';
import { runServed, startServed } from './foreground.ts';
import { findLoginProvider, formatIssueList, formatIssueTimeline } from './status.ts';
import {
  makeProductionLayers,
  makeTrackerSetup,
  readConfiguredPlugins,
  readHostSettings,
  makeRunner,
  whyRunnerRefuses,
} from '../src/services.ts';
import { fileStore, Store, writeIdleRunsCompressed } from '../src/store.ts';
import { parseLabelPatch, writeStoredRunLabels } from '../src/labels.ts';
import { formatReason, type RunRecord, isOnSubject } from '../src/record.ts';
import { sandboxImage } from '../src/exec.ts';

const manifest = new URL('../package.json', import.meta.url);
const { version } = parseJson(
  Schema.Struct({ version: Schema.String }),
  readFileSync(manifest, 'utf8'),
  manifest.pathname
);
const argv = process.argv.slice(2);
const verbs = await readInstanceVerbs(argv).catch((e: Error) => {
  console.error(e.message);
  return process.exit(1);
});
const parsed = await readArgs(argv, version, verbs);
if (typeof parsed === 'number') process.exit(parsed);
const { values, rest, flags } = parsed;
const { verb } = parsed;
const overrides = values.base === undefined ? {} : { base: values.base };
const usage = `see agi ${verb} --help`;
class Failure extends Error {
  code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}
process.on('uncaughtException', e => {
  console.error(e instanceof Failure ? e.message : e);
  process.exit(e instanceof Failure ? e.code : 1);
});
const fail = (message: string, code = 2): never => {
  throw new Failure(message, code);
};
const formatLoopFlags = (names: string[]) =>
  `${names.map(name => ` --instance ${formatShellWord(name)}`).join('')} --data ${formatShellWord(root)}`;
type InstanceEnv = Awaited<ReturnType<typeof readInstanceEnv>>;
const isIssueNumber = (k: number) => Number.isInteger(k) && k > 0;
const n = Number(rest[0]);
const numbered = () => (isIssueNumber(n) ? n : fail(`${verb} takes an issue number\n${usage}`));
const readText = () => rest.slice(1).join(' ').trim();
const relabel = async (data: string, id = rest[0] ?? '') => {
  try {
    const labels = await Effect.runPromise(writeStoredRunLabels(data, id, parseLabelPatch(rest.slice(1))));
    for (const [key, value] of Object.entries(labels)) console.log(`${key}=${value}`);
  } catch (e) {
    fail((e as Error).message);
  }
};
if (verb === 'label' && rest[0]?.includes('/')) {
  await relabel(dirname(resolve(rest[0])), basename(rest[0]));
  process.exit(0);
}
const listRuns = async (data: string, subject?: Subject) =>
  (await Effect.runPromise(Effect.flatMap(Store, s => s.list()).pipe(Effect.provide(fileStore(data))))).filter(r =>
    isRunOn(r, subject)
  );
const printRuns = (runs: readonly RunRecord[], tag = '') => {
  if (verb === 'resume' && !runs.length) console.log('0 runs parked by engine errors');
  for (const run of runs)
    console.log([`${tag}${run.id} ${run.step} ${run.status}`, formatReason(run)].filter(Boolean).join(': '));
};
const printPlainRuns = (runs: readonly RunRecord[]) => {
  printRuns(runs);
  for (const run of runs) {
    if (run.archived) console.log(`archived ${run.archived}`);
    for (const [step, text] of Object.entries(run.reported ?? {})) console.log(`${step}\n${text}`);
    for (const answer of run.answers ?? []) console.log(`input\n${answer.answer}`);
  }
};

const makeHarnessChoice = (provider: string | undefined) => ({
  provider,
  harness: values.harness,
});
const formatUnserved = (provider: Provider, harness: string) =>
  `${provider.name} does not serve ${harness}. It serves ${provider.harnesses.join(' and ')}.`;
const checkGraph = async (graph: string, i: Instance | undefined, loaded?: Graph) => {
  const problems = await Effect.runPromise(
    Effect.all([
      readHarnessFile(scope.settings),
      loaded ? Effect.succeed(loaded) : readConfiguredGraph(graph, scope.settings, i, overrides),
    ]).pipe(
      Effect.flatMap(([{ providers = [], provider: named }, loaded]) => {
        const provider = providers.find(p => p.name === named);
        return Effect.map(whyRunnerRefuses(scope.settings, loaded), refused => [
          ...(provider ? findUnserved(provider, loaded) : []),
          ...(refused ? [{ path: 'runner', message: refused }] : []),
        ]);
      }),
      Effect.catchTag('GraphError', e => Effect.succeed(e.problems)),
      Effect.provideService(ConfigProvider.ConfigProvider, scope.config)
    )
  );
  for (const p of problems) console.error(`${p.path}: ${p.message}`);
  console.log(problems.length ? `${problems.length} problem(s)` : 'ok');
  process.exit(problems.length ? 1 : 0);
};

const pickProvider = async (
  i: Instance,
  after: string,
  scope: InstanceEnv
): Promise<{ provider: Provider; ready?: boolean }> => {
  const { providers = [], provider: named } = await Effect.runPromise(readHarnessFile(scope.settings)).catch(
    (e: Error) => fail(e.message, 1)
  );
  if (named)
    return {
      provider:
        providers.find(p => p.name === named) ??
        fail(`no provider ${named}; the config has ${providers.map(p => p.name).join(', ')}`),
    };
  const found: { provider: Provider; ready: boolean }[] = [];
  const at = await readProviderHost(scope);
  for (const provider of providers) {
    const ready = await provider.ready(at);
    if (ready || (await provider.detect?.(at))) found.push({ provider, ready });
  }
  if (found.length === 0)
    fail(['No model to use.', ...providers.flatMap(p => (p.setup ? [`  ${p.setup}`] : [])), after].join('\n'), 1);
  if (found.length === 1) {
    writeInstanceProvider(i, found[0]!.provider.name);
    return found[0]!;
  }
  const names = found.map(f => f.provider.name);
  if (!process.stdin.isTTY) fail(`${names.join(' and ')} are ready; pass --provider ${names.join(' or --provider ')}`);
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await lines.question(`${names.join(' and ')} are ready. Use which? [${names.join('/')}] `)).trim();
  lines.close();
  const picked =
    found.find(f => f.provider.name === answer) ?? fail(`${answer || 'nothing'} is not one of ${names.join(', ')}`);
  writeInstanceProvider(i, picked.provider.name);
  return picked;
};

const readProviderHost = ({ settings, env }: InstanceEnv) => ({
  ...settings,
  image: settings.image ?? sandboxImage,
  env: { ...env, ...(settings.graph !== undefined && { AGENTGRAPH_DIR: settings.graph }) },
});

const applySettings = async (provider: Provider, i: Instance, scope: InstanceEnv) =>
  readInstanceEnv(
    i,
    makeHarnessChoice(provider.name),
    (await provider.settings?.(await readProviderHost(scope))) ?? {},
    commandEnv
  );

const findUnserved = (provider: Provider, graph: Graph) =>
  Object.values(graph.agents)
    .filter(a => !provider.harnesses.includes(a.harness))
    .map(a => ({
      path: a.path,
      message: formatUnserved(provider, a.harness),
    }));

const connect = async (i: Instance, graph: string, after: string, first: InstanceEnv, tag = '') => {
  const { provider, ready } = await pickProvider(i, after, first);
  let scope = await readInstanceEnv(i, makeHarnessChoice(provider.name), {}, commandEnv);
  scope.settings.graph = graph;
  if (values.save && values.provider) writeInstanceProvider(i, provider.name);
  const harness = values.harness ?? provider.harnesses[0]!;
  if (!provider.harnesses.includes(harness)) fail(`${formatUnserved(provider, harness)}\n${after}`);
  console.log(
    `${tag}agentgraph ${version}: ${harness} on ${provider.name}, ${await formatGraphName(i, graph)}, ${scope.settings.tracker} tracker`
  );
  console.log(`${tag}repo     ${i.checkout}, base ${i.base}`);
  const at = await readProviderHost(scope);
  if (!(ready ?? (await provider.ready(at))))
    await (
      provider.login ??
      (() => Promise.reject(new Error([`${provider.name} is not ready`, provider.setup].filter(Boolean).join('\n'))))
    )(at).catch((e: Error) => fail(`${e.message}\n${after}`, 1));
  scope = await applySettings(provider, i, scope).catch((e: Error) => fail(`${e.message}\n${after}`, 1));
  scope.settings.graph = graph;
  const s = scope.settings;
  const { loaded, runner } = await Effect.runPromise(
    Effect.gen(function* () {
      const loaded = yield* readConfiguredGraph(graph, s, i, overrides);
      return { loaded, runner: yield* makeRunner({ ...s, image: loaded.image }) };
    }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, scope.config))
  ).catch((e: Error) => fail(`${e.message}\n${after}`, 1));
  console.log(`${tag}runner   ${s.runner}`);
  const aliases = new Map(splitNames(s.proxy.models).map(pair => pair.split('=', 2) as [string, string]));
  return { provider, scope, runner, loaded, ...(values.model && { model: aliases.get(values.model) ?? values.model }) };
};

const checkServedGraph = (
  { provider, model, runner, loaded }: Awaited<ReturnType<typeof connect>>,
  scope: InstanceEnv
) => {
  if (model)
    scope.settings.proxy.models = ['*', ...Object.values(loaded.agents).flatMap(a => a.model ?? [])]
      .map(alias => `${alias}=${model}`)
      .join(',');
  const unserved = findUnserved(provider, loaded);
  if (unserved.length) throw new Error(unserved.map(p => `${p.path}: ${p.message}`).join('\n'));
  const refused = runner.whyRefused?.(loaded);
  if (refused) throw new Error(`runner: ${refused}`);
  return loaded;
};

const prepare = async (i: Instance, graph: string, after: string) => {
  const connection = await connect(i, graph, after, scope);
  scope = connection.scope;
  try {
    return { loaded: checkServedGraph(connection, scope), provider: connection.provider.name };
  } catch (e) {
    return fail(`${(e as Error).message}\n${after}`, 1);
  }
};

const stopping = new AbortController();
const trapInterrupt = (release?: () => Promise<void>) => {
  const stop = async (signal: NodeJS.Signals) => {
    if (signal === 'SIGTERM' || stopping.signal.aborted) {
      await release?.();
      process.exit(signal === 'SIGTERM' ? 143 : 130);
    }
    console.error('stopping; runs resume where they were on the next sync (Ctrl-C again quits now)');
    stopping.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
};

let trackerSetup: Awaited<ReturnType<typeof makeTrackerSetup>>;

const callVerbs = new Set(['stop', 'cancel', 'restart', 'answer', 'resume', 'archive', 'unarchive', 'move']);
const needsInstruction = (verb === 'check' && values.runs) || callVerbs.has(verb) || verb === 'start';
let instruction: Instruction | undefined;
const host = await readHostSettings({ data: values.data }).catch((e: Error) => fail(e.message));
const root = host.data;
const commandEnv = {
  ...(values.logs !== undefined && { AGENTGRAPH_CHECK_LOGS: values.logs }),
  ...(values.runner !== undefined && { AGENTGRAPH_RUNNER: values.runner }),
  ...(values.config !== undefined && { AGENTGRAPH_CONFIG: resolve(values.config) }),
};
const named = values.instance ?? [];
if (values.dir && !named.length && !values.repo && (verb !== 'check' || values.runs)) {
  const plain = await readInstanceEnv(undefined, makeHarnessChoice(values.provider), {}, commandEnv);
  if (!plain.settings.tracker) {
    instruction = needsInstruction ? instructed(true) : undefined;
    await runPlainFolder(resolve(values.dir), plain);
    process.exit(0);
  }
}
instruction = needsInstruction ? instructed() : undefined;
if (verb === 'loop' && rest.length && !['stop', 'restart'].includes(rest[0]!))
  fail(`loop takes stop or restart\n${usage}`);
const control = verb === 'loop' ? rest[0] : undefined;
if (control) {
  const repo = named.length ? undefined : await findRepo(resolve(values.repo ?? '.'));
  const all = findInstances(root);
  const picked = named.length
    ? await Promise.all(named.map(name => readPickedInstance(root, name, false))).catch((e: Error) => fail(e.message))
    : repo
      ? all.filter(i => i.checkout === readRealPath(repo))
      : all.filter(i => control === 'stop' || i.loop);
  await stopLoops(
    picked.filter(i => i !== undefined),
    all
  );
  if (control === 'stop') process.exit(0);
  values.detach = true;
}
if (named.length > 1 && verb !== 'loop') fail(`${verb} takes one --instance\n${usage}`);
if (verb === 'loop' && (named.length > 1 || (!named.length && !values.repo && !(await findRepo(resolve('.')))))) {
  for (const flag of ['repo', 'dir', 'base', 'runner', 'read-only'] as const)
    if (values[flag]) fail(`--${flag} applies to one instance; set it in each instance.yaml`);
  const served = named.length
    ? await Promise.all(named.map(name => readPickedInstance(root, name, false))).catch((e: Error) => fail(e.message))
    : findInstances(root).filter(i => i.loop);
  await loop(served.filter(i => i !== undefined));
  process.exit(0);
}
const saved = await readPickedInstance(root, named[0], values.repo !== undefined).catch((e: Error) => fail(e.message));
const checkout = saved && !values.repo ? saved.checkout : await findRepo(resolve(values.repo ?? '.'));
if (values.repo && !checkout) fail('--repo must name a readable git repo');
const isGraphCheck = verb === 'check' && values.dir !== undefined && !values.runs;
const i = isGraphCheck
  ? (saved ?? (checkout ? readInstance(root, basename(checkout)) : undefined))
  : checkout
    ? await ensureInstance(root, named[0], checkout, undefined, values['read-only']).catch((e: Error) =>
        fail(e.message)
      )
    : undefined;
let scope = await readInstanceEnv(i, makeHarnessChoice(values.provider), {}, commandEnv);
const graphDir = values.dir ?? scope.settings.graph;
const selected = i ? formatInstanceFlags(i.checkout, root, basename(i.dir)) : '';
if (isGraphCheck) await checkGraph(resolve(values.dir!), i);
if (!i) {
  if (verb === 'show') await showInstances(root);
  else fail(`${verb} runs inside a git repo, or pass --repo <dir>\n${usage}`);
} else {
  if (verb === 'prune-logs') {
    const { files, bytes } = await Effect.runPromise(
      runLocalActions(makeInstanceHost({ data: i.data }), client => client.prune({ apply: !!values.apply }))
    );
    console.log(`${values.apply ? 'deleted' : 'would delete'} ${files} unreferenced log(s), ${bytes} bytes`);
    process.exit(0);
  }
  if (verb === 'label') {
    await relabel(i.data);
    process.exit(0);
  }
  const graph =
    (verb === 'show' && rest[0] !== 'graph') || verb === 'import' || Object.hasOwn(verbs, verb)
      ? ''
      : await ensureInstanceGraph(i, graphDir).catch((e: Error) => fail(e.message, 1));
  scope.settings.graph = graph;
  if (verb === 'show' && rest[0] === 'graph') {
    console.log(`graph ${graph}`);
    for (const file of readdirSync(graph, { recursive: true, encoding: 'utf8' }).toSorted()) console.log(`  ${file}`);
    process.exit(0);
  }
  await runOnInstance(values.base === undefined ? i : { ...i, base: values.base }, await openTracker(i, scope), graph);
}

async function runPlainFolder(dir: string, scope: InstanceEnv) {
  if (!['start', 'show', 'loop', 'check', ...callVerbs].includes(verb))
    fail(`${verb} is not supported without a source`);
  if (values.base !== undefined || values['read-only']) fail('plain folders do not support --base or --read-only');
  if (values.detach || (verb === 'loop' && rest.length))
    fail('source-free loops currently run in the foreground; use --once or Ctrl-C');
  const loaded = await Effect.runPromise(readConfiguredGraph(dir, scope.settings));
  const data = root;
  const name = basename(data);
  const services = makeProductionLayers();
  let awakened = new AbortController();
  const run = (more: Pick<Parameters<typeof start>[0], 'instruction' | 'queue'> = {}) =>
    start({ graph: dir, loaded, issue: 'all', data, setup: scope, ...more }, services, stopping.signal);
  const served: ServedInstance = {
    name,
    data,
    repo: loaded.repo,
    every: scope.settings.every,
    graph: loaded,
    drive: call => run({ instruction: call }),
    poke: () => awakened.abort(),
    instancesChanged: Object.fromEntries(
      Object.entries(loaded.registry.instancesChanged).map(([plugin, hook]) => [
        plugin,
        more => hook({ data, env: scope.settings.pluginEnv, ...more }),
      ])
    ),
  };
  const call = loaded.registry.openRequests('engine', { data, env: scope.settings.pluginEnv }).call;
  if (verb === 'show') {
    await Effect.runPromise(
      Effect.promise(async () => {
        findServedInstance({ name, data, repo: loaded.repo, graph: loaded });
        if (rest[0] === 'graph') {
          console.log(`graph ${dir}`);
          for (const file of Object.keys(loaded.definition!.files).toSorted()) console.log(`  ${file}`);
        } else {
          printPlainRuns(
            rest[0]
              ? [(await call(engine.readRun, { id: rest[0], instance: name })).run]
              : await call(engine.listRuns, { instance: name })
          );
        }
      }).pipe(useFallback(data))
    );
    return;
  }
  const watching = makeWatchHost();
  const lock = verb === 'loop' ? await createLoopLock(data) : undefined;
  trapInterrupt(lock?.release);
  try {
    await watching.serve(served);
    if (instruction) {
      printPlainRuns(await run({ instruction, queue: !!readLoopHolder(data) }));
      return;
    }
    do {
      const wake = awakened;
      awakened = new AbortController();
      printPlainRuns(await run());
      if (values.once) break;
      await sleep(scope.settings.every * 60000, undefined, {
        signal: AbortSignal.any([wake.signal, stopping.signal]),
      }).catch(() => {});
    } while (!stopping.signal.aborted);
  } finally {
    await watching.stop();
    await lock?.release();
  }
}

async function openTracker(instance: Instance, scope: InstanceEnv) {
  const current = scope.settings;
  const quit = (e: Error) => fail(e.message, 1);
  const loaded = current.graph
    ? await Effect.runPromise(readConfiguredGraph(current.graph, current, instance, overrides)).catch(quit)
    : undefined;
  const registry = loaded?.registry ?? (await readConfiguredPlugins(current.config).catch(quit));
  const setup = await makeTrackerSetup(current, registry, stopping.signal).catch(quit);
  if (setup.mirror && !existsSync(setup.mirror))
    fail(
      `the tracker folder ${dirname(setup.mirror)} has no origin.git; restore it, or move ${instance.dir} aside to start anew`
    );
  return { setup, current, loaded };
}

function instructed(runTarget = false) {
  const call = {
    id: randomUUID(),
    at: new Date().toISOString(),
    source: { origin: 'cli', actor: 'cli', trusted: true },
  } as const;
  if (verb === 'resume') {
    if (values.parked && rest.length === 0) return { ...call, verb, input: {} };
    if (!values.parked && rest.length === 1) return { ...call, verb, run: rest[0]!, input: {} };
    return fail('usage: agi resume <run id>|--parked');
  }
  if (verb === 'archive' || verb === 'unarchive')
    return rest.length === 1 ? { ...call, verb, run: rest[0]!, input: {} } : fail(`usage: agi ${verb} <run id>`);
  if (verb === 'start') {
    const issue = Number(values.issue);
    if (!values.workflow || (!runTarget && !isIssueNumber(issue)))
      fail(`start takes --workflow <name>${runTarget ? '' : ' and --issue <n>'}\n${usage}`);
    if (runTarget && values.issue !== undefined) fail('this graph has no source; omit --issue');
    const text = rest.join(' ').trim();
    return {
      ...call,
      verb,
      ...(!runTarget && { issue }),
      workflow: values.workflow!,
      input: { ...(values.step && { step: values.step }), ...(text && { text }) },
    };
  }
  if (verb === 'move') {
    const move = rest[1];
    if (!rest[0] || (move !== 'pass' && move !== 'back')) fail('usage: agi move <run|issue> pass|back [why]');
    const input = { move, ...(rest.length > 2 && { why: rest.slice(2).join(' ') }) };
    return runTarget ? { ...call, verb, run: rest[0], input } : { ...call, verb, issue: numbered(), input };
  }
  if (verb !== 'check') {
    const text = readText();
    const input =
      verb === 'answer'
        ? { text }
        : verb === 'stop'
          ? { ...(text && { why: text }) }
          : verb === 'restart' && text
            ? { step: text }
            : {};
    return runTarget
      ? { ...call, verb, run: rest[0] ?? fail(`${verb} takes a run id`), input }
      : { ...call, verb, issue: numbered(), input };
  }
  if (!values.runs || rest.length === 0) fail('usage: agi check <check>... --runs [--workflow <name>] [--issue <n>]');
  const issue = Number(values.issue);
  if (values.issue !== undefined && !isIssueNumber(issue)) fail('--issue takes an issue number');
  return {
    kind: 'check' as const,
    checks: rest,
    ...(values.workflow !== undefined && { workflow: values.workflow }),
    ...(values.issue !== undefined && { issue }),
  };
}

function handles(layer: Layer.Layer<Subjects>, request: PluginRequest, config: ConfigProvider.ConfigProvider) {
  return Effect.runPromise(
    Effect.map(Subjects, subjects => subjects.handles(request)).pipe(
      Effect.provide(layer),
      Effect.provideService(ConfigProvider.ConfigProvider, config)
    )
  );
}

function ensureMirrorBase(setup: Awaited<ReturnType<typeof makeTrackerSetup>>, i: Instance) {
  return setup.mirror ? ensureBase({ ...i, tracker: dirname(setup.mirror) }) : undefined;
}

async function exportToRepo(
  layer: Layer.Layer<Subjects>,
  i: Instance,
  issue: number,
  config: ConfigProvider.ConfigProvider
) {
  if (!(await handles(layer, PullExport, config))) return undefined;
  return Effect.runPromise(
    runPullRequest(PullExport, i.data, issue, { checkout: i.checkout, auto: true }).pipe(
      Effect.provide(layer),
      Effect.provideService(ConfigProvider.ConfigProvider, config)
    )
  ).catch((e: Error) => ({ why: e.message }));
}

async function runOnInstance(
  i: Instance,
  { setup, current, loaded: opened }: Awaited<ReturnType<typeof openTracker>>,
  known: string
) {
  let graph = known;
  let prepared: Graph | undefined;
  trackerSetup = setup;
  const writer = setup.layer(current.trust, i.owner);
  const lock = callVerbs.has(verb)
    ? await createLoopLock(i.checkout, pid =>
        console.error(`waiting for the stopping loop (pid ${pid}) to exit`)
      ).catch((e: unknown) => (e instanceof LockHeldError ? undefined : Promise.reject(e)))
    : undefined;
  const queue = callVerbs.has(verb) && !lock;
  const startInstruction = async (instruction: Instruction) => {
    const graph = await synced();
    const loaded = queue
      ? (opened ?? (await Effect.runPromise(readConfiguredGraph(graph, scope.settings, i, overrides))))
      : (await prepare(i, graph, 'Nothing was driven.')).loaded;
    trapInterrupt(lock?.release);
    const drive = (instruction: Instruction) =>
      start(
        {
          graph,
          issue: 'all',
          data: i.data,
          instance: i,
          ...overrides,
          setup: { ...scope, tracker: trackerSetup },
          instruction,
          queue,
        },
        undefined,
        stopping.signal
      );
    if (queue || !('verb' in instruction) || instruction.verb !== 'start') return drive(instruction);
    const served = makeServedInstance(
      i,
      trackerSetup,
      () => scope,
      () => loaded,
      drive
    );
    return startServed(makeWatchHost(), served, () => drive(instruction));
  };
  const act = <A>(call: Parameters<typeof runLocalActions<A, unknown>>[1]) =>
    Effect.runPromise(
      runLocalActions(makeInstanceHost({ data: i.data }, { layer: writer }, { drive: startInstruction }), call)
    ).catch((e: Error) => fail(e.message, 1));
  const synced = async () => {
    graph ||= scope.settings.graph = await ensureInstanceGraph(i, graphDir).catch((e: Error) => fail(e.message, 1));
    const why = await ensureMirrorBase(setup, i);
    if (why) fail(why, 1);
    const uncommitted = await whyGraphUncommitted(i, graph);
    if (uncommitted) console.error(uncommitted);
    return graph;
  };
  const printQueued = (runs: readonly RunRecord[]) => {
    printRuns(runs);
    if (runs.some(r => r.status === 'running'))
      console.log(readLoopHolder(i.checkout) ? 'queued; the loop runs it' : 'queued; `agi loop` runs it');
  };
  const plugin = verbs[verb];
  if (plugin)
    return plugin.run(
      { args: rest, flags },
      {
        instance: i,
        layer: trust => setup.layer(trust ?? current.trust, i.owner),
        sync: async () => void (await synced()),
        prepare: async nothing => (prepared = (await prepare(i, await synced(), nothing)).loaded),
        drive: (issue, labels) => runIssueInForeground(i, issue, graph, prepared, labels),
        report: (issue, merged, written) => report(i, issue, merged, written),
        fail,
      }
    );
  switch (verb) {
    case 'studio':
      await synced();
      return openStudio(i);
    case 'start':
      return printQueued(await act(client => client.instruct(instruction!)));
    case 'show': {
      const { issues, runs, notes } = await act(client => client.show(rest[0] ? { issue: numbered() } : {}));
      if (rest[0]) {
        for (const t of issues) console.log(formatIssueTimeline({ ...t, events: t.events ?? [] }, t.diff ?? ''));
        for (const line of notes) console.log(line);
        return;
      }
      const lines = [
        ...(await Effect.runPromise(
          Effect.flatMap(Subjects, s =>
            s.handles(ReadTrackerNotes) ? s.send(ReadTrackerNotes, undefined) : Effect.succeed([])
          ).pipe(Effect.provide(writer), Effect.provideService(ConfigProvider.ConfigProvider, scope.config))
        )),
        ...findRunsWaitingOnPeople(runs).flatMap(run =>
          formatNextSteps(
            run,
            { plugin: scope.settings.tracker, repo: scope.settings.repo },
            selected,
            Object.keys(verbs)
          )
        ),
        ...notes,
      ];
      console.log(lines.length ? `Needs you\n${lines.join('\n')}\n` : 'Nothing needs you\n');
      console.log(formatIssueList(issues));
      return;
    }
    case 'check':
    case 'stop':
    case 'cancel':
    case 'restart':
    case 'answer':
    case 'resume':
    case 'archive':
    case 'unarchive': {
      if (verb === 'check' && !values.runs) return checkGraph(await synced(), i, opened);
      const runs = await act(client => client.instruct(instruction!)).finally(() => lock?.release());
      if (!queue || !runs.length) return verb === 'resume' ? printQueued(runs) : printRuns(runs);
      const ids = runs.map(r => r.id).join(', ');
      console.log(
        verb === 'resume'
          ? `resumed ${ids}; the loop drives it`
          : verb.endsWith('archive')
            ? `${verb}d ${ids}`
            : `a loop drives this repo and takes ${verb} on its next sync; queued on ${ids}`
      );
      return;
    }
    case 'loop':
      return loop([i]);
    case 'import': {
      if (rest.length < 1 || rest.length > 2)
        fail(`import takes a commit or patch file, then an optional issue file\n${usage}`);
      const id = await writeImportedRun(i, rest[0]!, {
        ...(values.from && { from: values.from }),
        ...(rest[1] && { issue: rest[1] }),
      }).catch((e: Error) => fail(e.message, 1));
      console.log(id);
      return;
    }
    default:
      fail(usage);
  }
}

function watchRuns(i: Instance, issue: number) {
  const shown = new Map<string, string>();
  const follow = (take = Infinity) =>
    runLocalActions(makeInstanceHost({ data: i.data }), client =>
      client.watch({ issue }).pipe(
        Stream.take(take),
        Stream.runForEach(runs =>
          Effect.sync(() => {
            for (const run of runs) {
              const now = `${run.step}: ${run.status === 'running' ? 'working' : run.status}`;
              if (shown.get(run.id) !== now) console.log(`#${issue} ${now}`);
              shown.set(run.id, now);
            }
          })
        )
      )
    ).pipe(Effect.tapError(e => Effect.sync(() => console.error(`Could not read runs: ${e.message}`))));
  const fiber = Effect.runFork(follow().pipe(Effect.retry(Schedule.spaced('1 second'))));
  return async () => {
    await Effect.runPromise(Fiber.interrupt(fiber));
    await Effect.runPromise(Effect.ignore(follow(1)));
  };
}

function makeServedInstance(
  i: Instance,
  setup: Awaited<ReturnType<typeof makeTrackerSetup>>,
  scope: () => InstanceEnv,
  graph: () => Graph,
  drive: ServedInstance['drive']
): ServedInstance {
  return {
    name: basename(i.dir),
    repo: scope().settings.repo,
    get every() {
      return scope().settings.every;
    },
    get graph() {
      return graph();
    },
    tracker: setup.tracker,
    data: i.data,
    ...(setup.dir !== undefined && { dir: setup.dir }),
    instancesChanged: setup.instancesChanged,
    drive,
  };
}

async function runIssueInForeground(
  i: Instance,
  issue: number,
  graph: string,
  prepared: Graph | undefined,
  labels: Record<string, string> = {}
) {
  trapInterrupt();
  if (readLoopHolder(i.checkout)) {
    console.log(`a loop drives this repo and takes #${issue} on its next sync; agi show ${issue}${selected}`);
    return;
  }
  const loaded = prepared ?? (await Effect.runPromise(readConfiguredGraph(graph, scope.settings, i, overrides)));
  const stop = watchRuns(i, issue);
  const runs = await runServed(
    makeWatchHost(),
    makeServedInstance(
      i,
      trackerSetup,
      () => scope,
      () => loaded,
      instruction =>
        start(
          {
            graph,
            issue: 'all',
            data: i.data,
            instance: i,
            ...overrides,
            setup: { ...scope, tracker: trackerSetup },
            instruction,
            queue: true,
          },
          undefined,
          stopping.signal
        )
    ),
    () =>
      start(
        {
          graph,
          issue,
          data: i.data,
          marked: true,
          instance: i,
          ...overrides,
          setup: { ...scope, tracker: trackerSetup },
          labels,
        },
        undefined,
        stopping.signal
      ).catch((e: unknown) => {
        if (!stopping.signal.aborted) throw e;
        return undefined;
      })
  );
  await stop();
  if (!runs) {
    console.log(Object.hasOwn(verbs, 'say') ? `stopped; agi say ${issue} "go on"${selected} resumes it` : 'stopped');
    process.exit(130);
  }
  if (runs.length === 0) console.log(`nothing to do on #${issue}`);
  return (await handles(trackerSetup.layer(scope.settings.trust), PullExport, scope.config))
    ? report(i, issue)
    : printRuns(runs);
}

function openStudio(i: Instance) {
  const dir = join(import.meta.dirname, '..', 'studio');
  if (!existsSync(join(dir, 'dev.ts')))
    fail('the studio runs from a clone of agentgraph, not the npm package; see The studio in docs/local.md', 1);
  if (!existsSync(join(dir, 'node_modules'))) {
    console.log(`studio   installing its dependencies once: npm ci --prefix ${dir}`);
    if (spawnSync('npm', ['ci', '--prefix', dir, '--no-audit', '--no-fund'], { stdio: 'inherit' }).status !== 0)
      fail('the studio install failed', 1);
  }
  const flags = ['--instance', basename(i.dir), '--data', root, ...(values.dir ? ['--dir', resolve(values.dir)] : [])];
  for (const name of ['host', 'port'] as const) if (values[name] !== undefined) flags.push(`--${name}`, values[name]);
  const config = values.config ?? process.env.AGENTGRAPH_CONFIG;
  const { status } = spawnSync(process.execPath, [join(dir, 'watch.ts'), '--repo', i.checkout, ...flags], {
    cwd: dir,
    stdio: 'inherit',
    env: {
      ...process.env,
      ...(config && { AGENTGRAPH_CONFIG: resolve(config) }),
      AGI_STUDIO_HARNESS_CHOICE: JSON.stringify(makeHarnessChoice(values.provider)),
    },
  });
  if (status) process.exit(status);
}

async function report(i: Instance, issue: number, merged = false, written?: Awaited<ReturnType<typeof exportToRepo>>) {
  const result = written ?? (await exportToRepo(trackerSetup.layer(scope.settings.trust), i, issue, scope.config));
  if (result && 'why' in result)
    console.log(
      `not written to your repo: ${result.why}${Object.hasOwn(verbs, 'export') ? `\n  agi export ${issue} ${i.readonly ? '--patch <file>' : '--as <branch>'}${selected}` : ''}`
    );
  else if (result) {
    const { ref, base, stat } = result;
    if (stat) console.log(`\n${stat}`);
    console.log(`In your repo: ${ref}    git diff ${formatShellWord(`${base}...${ref}`)}`);
    console.log(
      `Worktree:     git worktree add ${formatShellWord(`../${basename(i.checkout)}-${issue}`)} ${formatShellWord(ref)}`
    );
  }
  const runs = await listRuns(i.data, makeSubject(trackerSetup.binding, issue));
  const waiting = findRunsWaitingOnPeople(runs).flatMap(run =>
    formatNextSteps(run, { plugin: scope.settings.tracker, repo: scope.settings.repo }, selected, Object.keys(verbs))
  );
  for (const line of waiting.filter(l => !l.startsWith('  '))) console.log(line);
  const last = runs.toSorted((a, b) => a.started.localeCompare(b.started)).at(-1);
  if (last?.status === 'stopped') console.log(`${last.id} stopped at ${last.step}: ${last.reason}`);
  if (last?.status === 'stopped') {
    const trace = await Effect.runPromise(
      Effect.flatMap(Store, s => Stream.runCollect(s.read(last.id))).pipe(Effect.provide(fileStore(i.data)))
    );
    const name = findLoginProvider([...trace], last.step);
    if (name) {
      const providers = await Effect.runPromise(
        readHarnessFile(scope.settings).pipe(Effect.map(settings => settings.providers ?? []))
      ).catch((e: Error) => {
        console.error(`Could not read login providers: ${e.message}`);
        return [];
      });
      const why = providers.find(p => p.name === name)?.whyLogin?.();
      if (why) console.log(why);
    }
  }
  for (const line of readEngineErrors(i.data, runs)) console.log(line);
  const merge = result && !('why' in result) ? [`  git merge ${formatShellWord(result.ref)}`] : [];
  const steps = merged
    ? merge
    : [...waiting.filter(l => l.startsWith('  ')), `  agi show ${issue}${selected}`, `  agi studio${selected}`];
  if (steps.length) console.log(`Next:\n${steps.join('\n')}`);
}

async function loop(instances: Instance[]) {
  if (!instances.length) fail(`no instance under ${root} has loop: true; set it in instance.yaml or pass --instance`);
  if (values.detach) return detach(instances);
  const parallel = values.parallel === undefined ? undefined : Number(values.parallel);
  if (parallel !== undefined && !(Number.isInteger(parallel) && parallel > 0))
    fail(`--parallel takes a whole number above 0\n${usage}`);
  if (parallel !== undefined && values.once) fail(`--parallel caps a continuous loop; drop --once or --parallel`);
  const shared = parallel === undefined ? undefined : makeSlots(parallel);
  const served: Promise<void>[] = [];
  trapInterrupt(() => (stopping.abort(), Promise.allSettled(served).then(() => {})));
  const several = instances.length > 1;
  removeShellSettings(instances.length);
  const watching = makeWatchHost();
  let failed = 0;
  try {
    await Promise.all(
      instances.map(i =>
        serve(i, several ? `${basename(i.dir)}: ` : '', shared, served, watching).catch((e: unknown) => {
          if (!several) throw e;
          failed++;
          console.error(`${basename(i.dir)}: stopped: ${e instanceof Error ? e.message : String(e)}`);
        })
      )
    );
  } finally {
    await watching.stop();
  }
  if (failed) process.exit(1);
}

async function stopLoops(picked: Instance[], all: Instance[]) {
  const checkouts = new Set(picked.map(i => i.checkout));
  const held = new Map<number, string[]>();
  for (const i of picked) {
    const holder = readLoopHolder(i.checkout);
    if (!holder) console.log(`no loop on ${basename(i.dir)}`);
    else if (holder.host !== hostname())
      fail(`pid ${holder.pid} on ${holder.host} loops on ${basename(i.dir)}; stop it there`, 1);
    else held.set(holder.pid, [...(held.get(holder.pid) ?? []), basename(i.dir)]);
  }
  for (const [pid, names] of held) {
    const also = all.filter(i => !checkouts.has(i.checkout) && readLoopHolder(i.checkout)?.pid === pid);
    if (also.length)
      fail(
        `pid ${pid} also loops on ${also.map(i => basename(i.dir)).join(', ')}; name every instance it serves: agi loop ${control}${formatLoopFlags([...names, ...also.map(i => basename(i.dir))])}`
      );
  }
  for (const [pid, names] of held) {
    process.kill(pid, values.force ? 'SIGTERM' : 'SIGINT');
    console.log(`stopping pid ${pid} (${names.join(', ')})${values.force ? '' : '; agi stop --force ends it now'}`);
  }
  while (picked.some(i => held.has(readLoopHolder(i.checkout)?.pid ?? 0))) await sleep(200);
}

async function detach(instances: Instance[]) {
  const names = instances.map(i => basename(i.dir));
  const log = join(root, 'logs', `loop-${names.join('+')}-${new Date().toISOString().slice(0, 10)}.log`);
  const args = process.argv
    .slice(2)
    .filter(arg => arg !== 'restart')
    .filter(arg => !/^--(detach|force)(=|$)/.test(arg));
  mkdirSync(dirname(log), { recursive: true });
  appendFileSync(log, `== ${new Date().toISOString()} agi ${args.join(' ')}\n`);
  const from = statSync(log).size;
  const out = openSync(log, 'a');
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, ...args], {
    detached: true,
    stdio: ['ignore', out, out],
  });
  closeSync(out);
  child.unref();
  let code: number | undefined;
  child.once('exit', exit => (code = exit ?? 1));
  while (code === undefined && !instances.every(i => readLoopHolder(i.checkout)?.pid === child.pid)) await sleep(200);
  if (code !== undefined) {
    process.stderr.write(readFileSync(log).subarray(from));
    process.exit(code);
  }
  console.log(`loop pid ${child.pid} on ${names.join(', ')}; log ${log}`);
  process.exit(0);
}

async function serve(
  instance: Instance,
  tag: string,
  shared: ReturnType<typeof makeSlots> | undefined,
  served: Promise<void>[],
  watching: ReturnType<typeof makeWatchHost>
) {
  const lock = await createLoopLock(
    instance.checkout,
    pid => console.error(`${tag}waiting for the stopping loop (pid ${pid}) to exit`),
    stopping.signal
  ).catch((e: unknown) => {
    const holder = e instanceof LockHeldError && readLoopHolder(instance.checkout);
    if (stopping.signal.aborted) return undefined;
    if (!holder) throw e;
    const flags = formatLoopFlags([basename(instance.dir)]);
    const where = holder.host === hostname() ? '' : ` on ${holder.host}`;
    return fail(
      `pid ${holder.pid}${where} already loops on ${instance.checkout}; agi stop${flags}, or agi restart${flags}`,
      1
    );
  });
  if (!lock) return;
  stopping.signal.addEventListener('abort', () => void lock.stop(), { once: true });
  const ended = Promise.withResolvers<void>();
  served.push(ended.promise);
  try {
    await serveLocked(instance, tag, shared, watching);
  } finally {
    await lock.release();
    ended.resolve();
  }
}

async function serveLocked(
  i: Instance,
  tag: string,
  shared: ReturnType<typeof makeSlots> | undefined,
  watching: ReturnType<typeof makeWatchHost>
) {
  let scope = await readInstanceEnv(i, makeHarnessChoice(values.provider), {}, commandEnv);
  scope.settings.graph = await ensureInstanceGraph(i, values.dir ?? scope.settings.graph);
  const { setup } = await openTracker(i, scope);
  const moved = await ensureMirrorBase(setup, i);
  if (moved) fail(moved, 1);
  const uncommitted = await whyGraphUncommitted(i, scope.settings.graph);
  if (uncommitted) console.error(tag + uncommitted);
  const connection = await connect(i, scope.settings.graph, 'Nothing was driven.', scope, tag);
  scope = connection.scope;
  const pool = values.once ? undefined : makeDrivePool();
  const slots = { sessions: makeSlots(), parallel: shared?.narrow() ?? makeSlots() };
  const done = new AbortController();
  const halted = AbortSignal.any([stopping.signal, done.signal]);
  if (pool) halted.addEventListener('abort', pool.stop, { once: true });
  const selected = formatInstanceFlags(i.checkout, root, basename(i.dir));
  let why = '';
  let unserve: (() => unknown) | undefined;
  let awakened = new AbortController();
  try {
    const loaded = checkServedGraph(connection, scope);
    const startHere = (more: Pick<Parameters<typeof start>[0], 'instruction' | 'queue'>) =>
      start(
        {
          graph: scope.settings.graph!,
          loaded,
          issue: 'all',
          data: i.data,
          instance: i,
          ...overrides,
          setup: { ...scope, tracker: setup },
          slots,
          ...(pool && { pool }),
          ...more,
        },
        undefined,
        halted
      );
    const sync = () =>
      startHere({}).catch((e: unknown) => (halted.aborted ? [] : (console.error(...[tag].filter(Boolean), e), [])));
    while (!stopping.signal.aborted) {
      await writeIdleRunsCompressed(i.data, scope.settings.compress).catch((e: Error) =>
        console.error(`${tag}compressing idle runs failed: ${e.message}`)
      );
      const served = makeServedInstance(
        i,
        setup,
        () => scope,
        () => loaded,
        instruction => startHere({ instruction, queue: true })
      );
      served.poke = () => awakened.abort();
      if (!unserve)
        unserve = await watching
          .serve(served)
          .catch((e: Error) => (values.once ? fail(e.message, 1) : ((why = e.message), undefined)));
      if (why) console.error(tag + why);
      else {
        const decided: RunRecord[] = await sync();
        const runs = [...new Map([...decided, ...(pool?.settled.splice(0) ?? [])].map(r => [r.id, r])).values()];
        printRuns(runs, tag);
        const layer = setup.layer(scope.settings.trust);
        for (const issue of new Set(
          ((await handles(layer, PullExport, scope.config)) ? runs : [])
            .filter(isOnSubject)
            .map(r => readIssueNumber(r.subject))
        )) {
          const result = await exportToRepo(layer, i, issue, scope.config);
          if (result)
            console.log(
              tag +
                ('why' in result
                  ? `#${issue} not written: ${result.why}${Object.hasOwn(verbs, 'export') ? `; agi export ${issue} --as <branch>${selected}` : ''}`
                  : `#${issue} in your repo as ${result.ref}`)
            );
        }
      }
      if (values.once || stopping.signal.aborted) break;
      await sleep(scope.settings.every * 60_000, undefined, {
        signal: AbortSignal.any([stopping.signal, awakened.signal]),
      }).catch(() => {});
      awakened = new AbortController();
      if (stopping.signal.aborted) break;
      try {
        const moved = await ensureMirrorBase(setup, i);
        if (moved) throw new Error(moved);
        why = '';
      } catch (e) {
        why = (e as Error).message;
      }
    }
  } finally {
    done.abort();
    await pool?.stop();
    await unserve?.();
  }
}

async function showInstances(root: string) {
  const all = findInstances(root);
  if (all.length === 0) console.log(`no instances under ${root}`);
  for (const i of all) {
    const source = await readInstanceEnv(i, {}, {}, commandEnv)
      .then(({ settings }) => ({ plugin: settings.tracker, repo: settings.repo }))
      .catch(() => ({ plugin: '' }));
    const waiting = findRunsWaitingOnPeople(await listRuns(i.data)).flatMap(run =>
      formatNextSteps(run, source, formatInstanceFlags(i.checkout, root, basename(i.dir)), Object.keys(verbs))
    );
    console.log(`${i.checkout}${existsSync(i.checkout) ? '' : ' (gone)'}  ${i.dir}`);
    for (const line of waiting) console.log(`  ${line}`);
  }
}
