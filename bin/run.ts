#!/usr/bin/env node
import { isRunOn, readIssueNumber } from '../src/event.ts';
import { randomUUID } from 'node:crypto';
import type { Instance } from '../src/settings.ts';
import { readInstallationReach } from '../src/plugins/github.ts';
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
import { ConfigProvider, Effect, Fiber, type Layer, Redacted, Schedule, Schema, Stream } from 'effect';
import { readArgs } from './cli.ts';
import { makeInstanceHost, readEngineErrors, runLocalActions } from '../src/engine.ts';
import { PullExport, PullMerge, PullReview, runPullRequest } from '../src/plugins/pulls.ts';
import { makeDrivePool } from '../src/run/pool.ts';
import { type Instruction } from '../src/run/instruction.ts';
import { makeSlots } from '../src/run/execute.ts';
import type { Graph } from '../src/folder.ts';
import type { PluginRequest } from '../src/requests.ts';
import { SubjectClose, Subjects, writeSubject } from '../src/subjects.ts';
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
  writeImportedRun,
} from '../src/instance.ts';
import { findPullIssue, formatGraphName, whyGraphUncommitted, writeInstanceProvider } from './instance.ts';
import { JsonValue } from '../src/meta.ts';
import { parseJson } from '../src/read.ts';
import { removeShellSettings, readInstanceEnv, readTrackerEvents, start, writeTriggeringIssue } from '../src/main.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { createLoopLock, LockHeldError, readLoopHolder } from '../src/owner.ts';
import { findRunsWaitingOnPeople, formatInstanceFlags, formatNextSteps, formatShellWord } from '../src/status.ts';
import { findLoginProvider, formatIssueList, formatIssueTimeline } from './status.ts';
import {
  makeTrackerSetup,
  pickTracker,
  readConfiguredPlugins,
  readHostSettings,
  makeRunner,
  whyRunnerRefuses,
} from '../src/services.ts';
import { fileStore, Store, writeIdleRunsCompressed } from '../src/store.ts';
import { parseLabelPatch, parseLabels, writeStoredRunLabels } from '../src/labels.ts';
import { formatReason, type RunRecord, isOnSubject, sandboxImage } from '../src/types.ts';

const manifest = new URL('../package.json', import.meta.url);
const { version } = parseJson(
  Schema.Struct({ version: Schema.String }),
  readFileSync(manifest, 'utf8'),
  manifest.pathname
);
const parsed = await readArgs(process.argv.slice(2), version);
if (typeof parsed === 'number') process.exit(parsed);
const { values, rest } = parsed;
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
const startLabels = (() => {
  try {
    return parseLabels(parseLabelPatch(values['run-label'] ?? []));
  } catch (e) {
    return fail((e as Error).message);
  }
})();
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
const listRuns = async (data: string, issue?: number) =>
  (await Effect.runPromise(Effect.flatMap(Store, s => s.list()).pipe(Effect.provide(fileStore(data))))).filter(r =>
    isRunOn(r, issue)
  );
const printRuns = (runs: readonly RunRecord[], tag = '') => {
  if (verb === 'resume' && !runs.length) console.log('0 runs parked by engine errors');
  for (const run of runs)
    console.log([`${tag}${run.id} ${run.step} ${run.status}`, formatReason(run)].filter(Boolean).join(': '));
};
const makeHarnessChoice = (provider: string | undefined) => ({
  provider,
  harness: values.harness,
});
const formatUnserved = (provider: Provider, harness: string) =>
  `${provider.name} does not serve ${harness}. It serves ${provider.harnesses.join(' and ')}.`;
const checkGraph = async (graph: string, i: Instance | undefined) => {
  const picked = selection && existsSync(graph) && (await pickTracker(selection, scope.settings.config));
  const problems = await Effect.runPromise(
    Effect.all([readHarnessFile(scope.settings), readConfiguredGraph(graph, scope.settings, i, overrides)]).pipe(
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
  if (picked && 'problem' in picked) problems.push({ path: 'tracker', message: picked.problem });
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
  const runner = await Effect.runPromise(
    Effect.gen(function* () {
      const { image } = yield* readConfiguredGraph(graph, s, i, overrides);
      return yield* makeRunner({ ...s, image });
    }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, scope.config))
  ).catch((e: Error) => fail(`${e.message}\n${after}`, 1));
  console.log(`${tag}runner   ${s.runner}`);
  const aliases = new Map(splitNames(s.proxy.models).map(pair => pair.split('=', 2) as [string, string]));
  return { provider, scope, runner, ...(values.model && { model: aliases.get(values.model) ?? values.model }) };
};

const loadServedGraph = async (
  { provider, model, runner }: Awaited<ReturnType<typeof connect>>,
  graph: string,
  instance: Instance,
  scope: InstanceEnv
) => {
  const loaded = await Effect.runPromise(readConfiguredGraph(graph, scope.settings, instance, overrides));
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
  const loaded = await loadServedGraph(connection, graph, i, scope).catch((e: Error) =>
    fail(`${e.message}\n${after}`, 1)
  );
  return { loaded, provider: connection.provider.name };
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

const callVerbs = ['stop', 'cancel', 'restart', 'answer', 'resume'];
if (verb === 'start' && values.issue === undefined && values.step !== undefined)
  fail('start takes --step only with --issue');
const instruction =
  (verb === 'check' && values.runs) || callVerbs.includes(verb) || (verb === 'start' && values.issue !== undefined)
    ? instructed()
    : undefined;
const host = await readHostSettings({ data: values.data }).catch((e: Error) => fail(e.message));
const root = host.data;
const commandEnv = {
  ...(values.logs !== undefined && { AGENTGRAPH_CHECK_LOGS: values.logs }),
  ...(values.tracker !== undefined && { AGENTGRAPH_TRACKER: values.tracker }),
  ...(values.runner !== undefined && { AGENTGRAPH_RUNNER: values.runner }),
  ...(values.config !== undefined && { AGENTGRAPH_CONFIG: resolve(values.config) }),
};
const named = values.instance ?? [];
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
  for (const flag of ['repo', 'dir', 'base', 'tracker', 'runner', 'read-only'] as const)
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
const selection = scope.settings.tracker;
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
  if (
    verb === 'show' &&
    rest[0] !== 'graph' &&
    !['folder', 'github'].includes(selection) &&
    !existsSync(join(resolve(selection), 'origin.git'))
  ) {
    const runs = await listRuns(i.data, rest[0] ? numbered() : undefined);
    printRuns(runs);
    for (const line of findRunsWaitingOnPeople(runs).flatMap(run => formatNextSteps(run, undefined, selected)))
      console.log(line);
    process.exit(0);
  }
  const graph =
    ((verb === 'show' && rest[0] !== 'graph') || ['export', 'close', 'import'].includes(verb)) &&
    ['folder', 'github'].includes(selection)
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

async function openTracker(instance: Instance, scope: InstanceEnv) {
  const current = scope.settings;
  const setup = await makeTrackerSetup(current).catch((e: Error) => fail(e.message, 1));
  if (setup.mirror && !existsSync(setup.mirror))
    fail(
      `the tracker folder ${instance.tracker} has no origin.git; restore it, or move ${instance.dir} aside to start anew`
    );
  return { setup, current };
}

function instructed() {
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
  if (verb === 'start') {
    const issue = Number(values.issue);
    if (!isIssueNumber(issue) || !values.workflow) fail('start --issue takes an issue number and --workflow <name>');
    const text = rest.join(' ').trim();
    return {
      ...call,
      verb,
      issue,
      workflow: values.workflow!,
      input: { ...(values.step && { step: values.step }), ...(text && { text }) },
    };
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
    return { ...call, verb, issue: numbered(), input };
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

async function runOnInstance(i: Instance, { setup, current }: Awaited<ReturnType<typeof openTracker>>, graph: string) {
  trackerSetup = setup;
  const writer = setup.layer(current.trust, i.owner);
  const format = (await readConfiguredPlugins(current.config)).syntaxes[0]?.format;
  const startInstruction = async (instruction: Instruction) => {
    const graph = await synced();
    await prepare(i, graph, 'Nothing was driven.');
    trapInterrupt();
    return start(
      {
        graph,
        issue: 'all',
        data: i.data,
        instance: i,
        ...overrides,
        setup: { ...scope, tracker: trackerSetup },
        instruction,
      },
      undefined,
      stopping.signal
    );
  };
  const act = <A>(call: Parameters<typeof runLocalActions<A, unknown>>[1]) =>
    Effect.runPromise(
      runLocalActions(
        makeInstanceHost(
          { data: i.data, ...(format && { format }) },
          { layer: writer, local: setup.local },
          { instance: i, drive: startInstruction }
        ),
        call
      )
    ).catch((e: Error) => fail(e.message, 1));
  const synced = async () => {
    const why = await ensureMirrorBase(setup, i);
    if (why) fail(why, 1);
    const uncommitted = await whyGraphUncommitted(i, graph);
    if (uncommitted) console.error(uncommitted);
    return graph;
  };
  switch (verb) {
    case 'studio':
      await synced();
      return openStudio(i);
    case 'start': {
      if (instruction) return printRuns(await act(client => client.instruct(instruction)));
      if (!setup.local) fail("open the issue on the tracker; the App's own issues do not start runs");
      const text = rest.join(' ').trim();
      if (!text) fail(`start takes the issue text\n${usage}`);
      const graph = await synced();
      const { loaded } = await prepare(i, graph, 'Nothing was filed.');
      if (values['run-label'] && readLoopHolder(i.checkout))
        fail(
          `a loop drives this repo, so the run is not started here: start without --run-label, then agi label <run id>${selected}`
        );
      const issue = await writeTriggeringIssue(
        loaded,
        setup.layer(loaded.trust, i.owner),
        text,
        i.owner,
        values.workflow,
        values.label
      ).catch((e: Error) => fail(e.message));
      console.log(`#${issue} ${text.split('\n')[0]}`);
      return runIssueInForeground(i, issue, graph);
    }
    case 'say': {
      const tracker = setup.local ? writer : fail("comment on the tracker; the App's own comments do not reach runs");
      if (!readText()) fail(`say takes text\n${usage}`);
      const issue = await findPullIssue(tracker, i.data, numbered(), scope.config);
      const graph = await synced();
      await prepare(i, graph, 'Nothing was posted.');
      if (values.line) {
        const [, path, line] = /^(.+):(\d+)$/.exec(values.line) ?? fail('--line takes <path>:<line>');
        if (await handles(tracker, PullReview, scope.config))
          await Effect.runPromise(
            runPullRequest(PullReview, i.data, n, {
              kind: 'comment',
              comment: {
                body: format?.({ verb: 'answer', input: { text: readText() } }) ?? readText(),
                path: path!,
                line: Number(line),
              },
            }).pipe(Effect.provide(tracker), Effect.provideService(ConfigProvider.ConfigProvider, scope.config))
          );
      } else await act(client => client.say({ issue: n, text: readText() }));
      if (values.label)
        await Effect.runPromise(
          writeSubject(issue, { kind: 'label', add: values.label, remove: [] }).pipe(Effect.provide(tracker))
        );
      return runIssueInForeground(i, issue, graph);
    }
    case 'review': {
      if (!(await handles(setup.layer(current.trust), PullReview, scope.config)))
        fail('review this pull request on the tracker');
      const verdict = ({ approve: 'approved', changes: 'changes_requested' } as const)[
        rest[1] as 'approve' | 'changes'
      ];
      if (!verdict) fail('review takes approve or changes');
      const text = rest.slice(2).join(' ').trim();
      const issue = await findPullIssue(setup.layer(current.trust), i.data, numbered(), scope.config);
      const graph = await synced();
      const prepared = verdict === 'changes_requested' && (await prepare(i, graph, 'Nothing was posted.'));
      await act(client => client.review({ issue: n, verdict, text }));
      if (prepared) return runIssueInForeground(i, issue, graph);
      console.log(`approved #${n}`);
      return;
    }
    case 'merge': {
      if (!(await handles(setup.layer(current.trust), PullMerge, scope.config)))
        fail('merge this pull request on the tracker');
      await synced();
      const pull = await act(client => client.merge({ issue: numbered() }));
      console.log(`${pull.base} at ${pull.head.slice(0, 7)} in agentgraph`);
      return report(i, n, true);
    }
    case 'export': {
      if (!(await handles(setup.layer(current.trust), PullExport, scope.config)))
        fail('export applies to a local tracker');
      const result = await act(client =>
        client.export({
          issue: numbered(),
          ...(values.as && { as: values.as }),
          ...(values.patch && { patch: values.patch }),
        })
      );
      if (!result) return fail(`#${n} has no pull request`, 1);
      if ('why' in result)
        return fail(values.patch ? result.why : `${result.why}; try --as <branch> or --patch <file>`, 1);
      if (!values.patch) return report(i, n, false, result);
      console.log(`${result.stat}\nPatch: ${result.ref}    git am ${formatShellWord(result.ref)}`);
      return;
    }
    case 'close': {
      if (!(await handles(setup.layer(current.trust), SubjectClose, scope.config)))
        fail('close this issue on the tracker');
      const closed = await act(client => client.close({ issue: numbered() }));
      console.log(closed.length ? `closed #${closed.join(' and #')}` : `nothing open on #${n}`);
      return;
    }
    case 'show': {
      const { issues, runs, notes } = await act(client => client.show(rest[0] ? { issue: numbered() } : {}));
      if (rest[0]) {
        for (const t of issues) console.log(formatIssueTimeline({ ...t, events: t.events ?? [] }, t.diff ?? ''));
        for (const line of notes) console.log(line);
        return;
      }
      const lines = [
        ...(scope.settings.tracker === 'github'
          ? await Effect.runPromise(
              readInstallationReach({
                repo: scope.env.AGENTGRAPH_FORK || scope.settings.repo,
                id: scope.env.AGENTGRAPH_APP_ID!,
                key: Redacted.make(scope.env.AGENTGRAPH_APP_KEY!),
              })
            )
          : []),
        ...findRunsWaitingOnPeople(runs).flatMap(run =>
          formatNextSteps(run, scope.settings.tracker === 'github' ? scope.settings.repo : undefined, selected)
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
    case 'resume': {
      if (verb === 'check' && !values.runs) return checkGraph(await synced(), i);
      return printRuns(await act(client => client.instruct(instruction!)));
    }
    case 'loop':
      return loop([i]);
    case 'import': {
      if (rest.length < 1 || rest.length > 2)
        fail(`import takes a commit or patch file, then an optional issue file\n${usage}`);
      const input =
        values.meta === undefined ? undefined : parseJson(JsonValue, readFileSync(values.meta, 'utf8'), values.meta);
      const id = await writeImportedRun(i, rest[0]!, {
        version,
        ...(values.from && { from: values.from }),
        ...(rest[1] && { issue: rest[1] }),
        ...(input !== undefined && { input }),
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

async function runIssueInForeground(i: Instance, issue: number, graph: string) {
  trapInterrupt();
  if (readLoopHolder(i.checkout)) {
    console.log(`a loop drives this repo and takes #${issue} on its next sync; agi show ${issue}${selected}`);
    return;
  }
  const stop = watchRuns(i, issue);
  const runs = await start(
    {
      graph,
      issue,
      data: i.data,
      marked: true,
      instance: i,
      ...overrides,
      setup: { ...scope, tracker: trackerSetup },
      labels: startLabels,
    },
    undefined,
    stopping.signal
  ).catch((e: unknown) => {
    if (!stopping.signal.aborted) throw e;
    return undefined;
  });
  await stop();
  if (!runs) {
    console.log(`stopped; agi say ${issue} "go on"${selected} resumes it`);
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
      `not written to your repo: ${result.why}\n  agi export ${issue} ${i.readonly ? '--patch <file>' : '--as <branch>'}${selected}`
    );
  else if (result) {
    const { ref, base, stat } = result;
    if (stat) console.log(`\n${stat}`);
    console.log(`In your repo: ${ref}    git diff ${formatShellWord(`${base}...${ref}`)}`);
    console.log(
      `Worktree:     git worktree add ${formatShellWord(`../${basename(i.checkout)}-${issue}`)} ${formatShellWord(ref)}`
    );
  }
  const runs = await listRuns(i.data, issue);
  const waiting = findRunsWaitingOnPeople(runs).flatMap(run =>
    formatNextSteps(run, scope.settings.tracker === 'github' ? scope.settings.repo : undefined, selected)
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
  for (const line of await Effect.runPromise(readEngineErrors(makeInstanceHost({ data: i.data }).store, i.data, runs)))
    console.log(line);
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
  const watching = values.once ? undefined : makeWatchHost();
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
    await watching?.stop();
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
  watching?: ReturnType<typeof makeWatchHost>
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
  watching?: ReturnType<typeof makeWatchHost>
) {
  let scope = await readInstanceEnv(i, makeHarnessChoice(values.provider), {}, commandEnv);
  scope.settings.graph = await ensureInstanceGraph(i, values.dir ?? scope.settings.graph);
  let { setup, current } = await openTracker(i, scope);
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
  const selected = formatInstanceFlags(i.checkout, root, basename(i.dir));
  let why = '';
  const sync = (poll?: true) =>
    start(
      {
        graph: scope.settings.graph!,
        issue: 'all',
        data: i.data,
        instance: i,
        ...overrides,
        setup: { ...scope, tracker: setup },
        slots,
        ...(pool && { pool }),
        ...(poll && { poll }),
      },
      undefined,
      halted
    ).catch((e: unknown) => (halted.aborted ? [] : (console.error(...[tag].filter(Boolean), e), [])));
  let lapping: Promise<void> | undefined;
  let again = false;
  const lap = () => {
    again = true;
    lapping ??= (async () => {
      while (again && !halted.aborted) {
        again = false;
        if (!why) await sync(true);
      }
      lapping = undefined;
    })();
  };
  let woken: AbortController | undefined;
  let loaded: Graph | undefined;
  let unserve: (() => unknown) | undefined;
  try {
    while (!stopping.signal.aborted) {
      const graph = scope.settings.graph!;
      current = scope.settings;
      await writeIdleRunsCompressed(i.data, current.compress).catch((e: Error) =>
        console.error(`${tag}compressing idle runs failed: ${e.message}`)
      );
      why ||= await loadServedGraph(connection, graph, i, scope).then(
        g => ((loaded = g), ''),
        (e: Error) => e.message
      );
      if (pool && loaded && !unserve)
        unserve = await watching?.serve({
          name: basename(i.dir),
          repo: current.repo,
          watches: setup.watches ?? {},
          tracker: setup.tracker ?? '',
          get graph() {
            return loaded!;
          },
          data: i.data,
          get every() {
            return current.every;
          },
          ...(setup.dir !== undefined && { dir: setup.dir }),
          readEvents: since => readTrackerEvents(setup, loaded!, scope.config, since),
          lap,
          sweep: () => woken?.abort(),
        });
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
                  ? `#${issue} not written: ${result.why}; agi export ${issue} --as <branch>${selected}`
                  : `#${issue} in your repo as ${result.ref}`)
            );
        }
      }
      if (values.once || stopping.signal.aborted) break;
      woken = new AbortController();
      await sleep(current.every * 60_000, undefined, {
        signal: AbortSignal.any([stopping.signal, woken.signal]),
      }).catch(() => {});
      woken = undefined;
      if (stopping.signal.aborted) break;
      const last = scope;
      try {
        scope = await applySettings(
          connection.provider,
          i,
          await readInstanceEnv(i, makeHarnessChoice(connection.provider.name), {}, commandEnv)
        );
      } catch (e) {
        scope = last;
        console.error(`${tag}the settings did not refresh, the next sync keeps the last: ${(e as Error).message}`);
      }
      try {
        const moved = await ensureMirrorBase(setup, i);
        if (moved) throw new Error(moved);
        scope.settings.graph = await ensureInstanceGraph(i, values.dir ?? scope.settings.graph);
        ({ setup } = await openTracker(i, scope));
        why = '';
      } catch (e) {
        why = (e as Error).message;
      }
    }
  } finally {
    unserve?.();
    done.abort();
    await lapping;
    await pool?.stop();
  }
}

async function showInstances(root: string) {
  const all = findInstances(root);
  if (all.length === 0) console.log(`no instances under ${root}`);
  for (const i of all) {
    const waiting = findRunsWaitingOnPeople(await listRuns(i.data)).flatMap(run =>
      formatNextSteps(
        run,
        i.trackerName === 'github' ? i.repo : undefined,
        formatInstanceFlags(i.checkout, root, basename(i.dir))
      )
    );
    console.log(`${i.checkout}${existsSync(i.checkout) ? '' : ' (gone)'}  ${i.dir}`);
    for (const line of waiting) console.log(`  ${line}`);
  }
}
