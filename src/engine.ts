import { randomUUID } from 'node:crypto';
import type { Instance } from './settings.ts';
import { existsSync, readdirSync } from 'node:fs';
import { Effect, Layer, Schedule, Stream } from 'effect';
import { HttpRouter } from 'effect/http';
import { type Rpc, type RpcGroup, RpcSerialization, RpcServer } from 'effect/rpc';
import { ActionError, Actions, ActionUser, runActions } from './actions.ts';
import { readRunLabels, writeStoredRunLabels } from './labels.ts';
import type { Instruction } from './run/instruction.ts';
import { fileStore, getRecordPath, pruneLogs, readChecksSync, readRunSync, Store } from './store.ts';
import { Tracker, type TrackerSetup, writeProposal } from './tracker.ts';
import { formatComment } from './services.ts';
import { findCheckVerdicts, findLatestChecks } from './trace.ts';
import { type InstanceHost, type Run, type RunRecord, TrackerError } from './types.ts';

type StoredRun = ReturnType<InstanceHost['readRuns']>[number];

const readStoredRun = (data: string, id: string, versions: Record<string, string>): StoredRun | undefined => {
  const run = readRunSync(data, id);
  if (!run) return undefined;
  return {
    data,
    run,
    labels: readRunLabels(data, id),
    latest: findLatestChecks(readChecksSync(data, id), versions),
  };
};

export const readStoredRuns = ({
  data,
  checks = {},
}: Pick<InstanceHost, 'data'> & { checks?: InstanceHost['checks'] }) => {
  const versions = Object.fromEntries(Object.entries(checks).map(([check, c]) => [check, c.version]));
  return (existsSync(data) ? readdirSync(data) : []).flatMap(id => readStoredRun(data, id, versions) ?? []);
};

export const readEngineErrors = (store: Pick<InstanceHost['store'], 'read'>, data: string, runs: readonly Run[]) =>
  Effect.map(
    Effect.forEach(
      runs.filter(run => run.status === 'waiting' && run.retried),
      run =>
        Effect.map(Stream.runCollect(store.read(run.id)), trace => [
          `cause    ${trace.flatMap(t => ('outcome' in t && t.outcome.kind === 'ask' ? [t.outcome.question] : [])).at(-1) ?? 'not traced'}`,
          `trace    ${getRecordPath(data, run.id, 'trace')}`,
        ])
    ),
    lines => lines.flat()
  );

export const makeInstanceHost = (
  config: Pick<InstanceHost, 'data'> & { checks?: InstanceHost['checks'] },
  tracker?: Omit<TrackerSetup, 'layer'> & { layer: Layer.Layer<Tracker> },
  local?: { instance: Instance; drive: (instruction: Instruction) => Promise<RunRecord[]> }
) => {
  const { data } = config;
  const store: InstanceHost['store'] = Effect.runSync(Store.pipe(Effect.provide(fileStore(data))));
  const service = tracker && Effect.runSync(Effect.cached(Effect.provide(Tracker, tracker.layer)));
  const missing = new TrackerError({ message: 'this studio serves no tracker' });
  const provided = <A>(effect: Effect.Effect<A, TrackerError, Tracker>) =>
    service ? Effect.flatMap(service, t => Effect.provideService(effect, Tracker, t)) : Effect.fail(missing);
  const reads: InstanceHost['tracker'] = {
    issues: filter => provided(Effect.flatMap(Tracker, t => t.issues(filter))),
    issue: n => provided(Effect.flatMap(Tracker, t => t.issue(n))),
    since: (cursor, columns) =>
      service ? Stream.unwrap(Effect.map(service, t => t.since(cursor, columns))) : Stream.fail(missing),
  };
  const host: InstanceHost = {
    data,
    ...(config.checks && { checks: config.checks }),
    store,
    tracker: reads,
    readRuns: () => readStoredRuns(config),
  };
  const fail = (e: unknown) => ActionError.make({ message: e instanceof Error ? e.message : String(e) });
  const attempt = <A>(act: () => Promise<A>) => Effect.tryPromise({ try: act, catch: fail });
  const refuse = Effect.fail(ActionError.make({ message: 'this host serves no instance' }));
  const own = <A>(act: ((i: Instance) => Promise<A>) | false | undefined) =>
    local && act ? attempt(() => act(local.instance)) : refuse;
  const actions = Actions.of({
    runs: () => refuse,
    run: () => refuse,
    results: () => refuse,
    watch: ({ issue }) =>
      Stream.fromEffectSchedule(store.list(issue === undefined ? {} : { issue }), Schedule.spaced('1 second')).pipe(
        Stream.changes,
        Stream.buffer({ capacity: 1, strategy: 'sliding' }),
        Stream.mapError(fail)
      ),
    show: ({ issue }) =>
      Effect.gen(function* () {
        const runs = yield* store.list(issue === undefined ? {} : { issue });
        const pull = issue && tracker?.readPull ? yield* attempt(() => tracker.readPull!(data, issue)) : undefined;
        const issues =
          issue === undefined
            ? yield* reads.issues()
            : yield* Effect.forEach([...new Set([issue, pull?.number ?? issue])], n =>
                Effect.map(reads.issue(n), t => ({ ...t, diff: n === pull?.number ? pull.diff : '' }))
              );
        return { issues, runs, notes: yield* readEngineErrors(store, data, runs) };
      }).pipe(Effect.mapError(fail)),
    say: ({ issue, text }) =>
      (!tracker || tracker.writeAs
        ? provided(writeProposal(issue, { kind: 'comment', body: formatComment(text) }))
        : Effect.fail(new TrackerError({ message: 'comment on the tracker; this host does not post there' }))
      ).pipe(Effect.asVoid, Effect.mapError(fail)),
    log: ({ hash }) =>
      store.readLog(hash).pipe(
        Effect.map(text => text ?? null),
        Effect.mapError(fail)
      ),
    verdicts: ({ workflow, step, check }) =>
      Effect.gen(function* () {
        const runs = yield* Effect.forEach(yield* store.listRecords({ workflow }), run =>
          Effect.map(store.readChecks(run.id), checks => ({ run, checks }))
        );
        return findCheckVerdicts(runs, step, check);
      }).pipe(Effect.mapError(fail)),
    label: ({ id, patch }) => writeStoredRunLabels(data, id, patch).pipe(Effect.mapError(fail)),
    instruct: instruction => (local ? attempt(() => local.drive(instruction)) : refuse),
    review: ({ issue, verdict, text }) =>
      own(
        tracker?.writePullEvent && (i => tracker.writePullEvent!(i, issue, { kind: verdict, comment: { body: text } }))
      ),
    merge: ({ issue }) => own(tracker?.merge && (i => tracker.merge!(i, issue))),
    export: ({ issue, ...to }) => own(tracker?.export && (async i => (await tracker.export!(i, issue, to)) ?? null)),
    prune: ({ apply }) => attempt(() => pruneLogs(data, apply)),
    close: ({ issue }) => own(tracker?.close && (i => tracker.close!(i, issue))),
  });
  return { ...host, actions };
};

const userHeader = 'x-agentgraph-user';
const localActions = new Set(['instruct', 'review', 'merge', 'export', 'close', 'prune']);
const writeActions = new Set([...localActions, 'say', 'label']);

export const makeActionWebHandler = (
  host: Pick<ReturnType<typeof makeInstanceHost>, 'actions'>,
  own: {
    readonly [K in 'runs' | 'run' | 'results']?: Rpc.ToHandlerFn<
      Rpc.ExtractTag<RpcGroup.Rpcs<typeof Actions>, K>,
      never
    >;
  } = {},
  readOnly = false
) => {
  const key = randomUUID();
  const { handler } = HttpRouter.toWebHandler(
    RpcServer.layerHttp({ group: Actions, path: '/', protocol: 'http' }).pipe(
      Layer.provide([
        Actions.toLayer({ ...host.actions, ...own }),
        Layer.succeed(ActionUser)((effect, { rpc, headers }) => {
          const given = headers[userHeader] ?? '';
          const user = given.startsWith(`${key}:`) ? given.slice(key.length + 1) : '';
          const why = !user
            ? 'log in first'
            : readOnly && writeActions.has(rpc._tag)
              ? `${rpc._tag} refused: a store read through ?data= is read-only`
              : user !== 'local' && localActions.has(rpc._tag)
                ? `${rpc._tag} runs only from the agi CLI`
                : undefined;
          return why ? Effect.fail(ActionError.make({ message: why })) : effect;
        }),
        RpcSerialization.layerNdjson,
      ])
    ),
    { disableLogger: true }
  );
  return (request: Request, user: string | undefined) => {
    request.headers.set(userHeader, user ? `${key}:${user}` : '');
    return handler(request);
  };
};

export const runLocalActions = <A, E>(
  host: Pick<ReturnType<typeof makeInstanceHost>, 'actions'>,
  use: Parameters<typeof runActions<A, E>>[2]
) => {
  const handle = makeActionWebHandler(host);
  return runActions('http://local/', (input, init) => handle(new Request(input, init), 'local'), use);
};
