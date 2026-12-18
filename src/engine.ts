import { isRunOn } from './event.ts';
import { randomUUID } from 'node:crypto';
import type { Instance } from './settings.ts';
import type { Syntax } from './plugin.ts';
import { Effect, Layer, Schedule, Stream } from 'effect';
import { HttpRouter } from 'effect/http';
import { type Rpc, type RpcGroup, RpcSerialization, RpcServer } from 'effect/rpc';
import { ActionError, Actions, ActionUser, runActions } from './actions.ts';
import { writeStoredRunLabels } from './labels.ts';
import type { Instruction } from './run/instruction.ts';
import { fileStore, getRecordPath, pruneLogs, Store } from './store.ts';
import { findSubjects, readSubject, readSubjectEvents, SubjectClose, Subjects, writeProposal } from './subjects.ts';
import {
  mergePull,
  PullExport,
  PullMerge,
  PullRead,
  PullReview,
  runPullRequest,
  writeClosedIssue,
} from './trackers.ts';
import type { PluginRequest } from './requests.ts';
import { findCheckVerdicts } from './trace.ts';
import { type InstanceHost, type Run, type RunRecord, TrackerError } from './types.ts';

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
  config: Pick<InstanceHost, 'data'> & { checks?: InstanceHost['checks']; format?: Syntax['format'] },
  tracker?: { layer: Layer.Layer<Subjects>; local?: true | undefined },
  local?: { instance: Instance; drive: (instruction: Instruction) => Promise<RunRecord[]> }
) => {
  const { data } = config;
  const store: InstanceHost['store'] = Effect.runSync(Store.pipe(Effect.provide(fileStore(data))));
  const services = tracker && Effect.runSync(Effect.cached(Effect.provide(Effect.context<Subjects>(), tracker.layer)));
  const missing = new TrackerError({ message: 'this studio serves no tracker' });
  const provided = <A>(effect: Effect.Effect<A, TrackerError, Subjects>) =>
    services ? Effect.flatMap(services, context => Effect.provide(effect, context)) : Effect.fail(missing);
  const fail = (e: unknown) => ActionError.make({ message: e instanceof Error ? e.message : String(e) });
  const attempt = <A>(act: () => Promise<A>) => Effect.tryPromise({ try: act, catch: fail });
  const refuse = Effect.fail(ActionError.make({ message: 'this host serves no instance' }));
  const own = <A>(request: PluginRequest, act: (i: Instance) => Effect.Effect<A, TrackerError, Subjects>) =>
    local && services
      ? provided(
          Effect.flatMap(Subjects, subjects =>
            subjects.handles(request)
              ? act(local.instance)
              : Effect.fail(new TrackerError({ message: 'this host serves no instance' }))
          )
        ).pipe(Effect.mapError(fail))
      : refuse;
  const listOn = (issue?: number) => Effect.map(store.list(), runs => runs.filter(r => isRunOn(r, issue)));
  const actions = Actions.of({
    runs: () => refuse,
    run: () => refuse,
    results: () => refuse,
    watch: ({ issue }) =>
      Stream.fromEffectSchedule(listOn(issue), Schedule.spaced('1 second')).pipe(
        Stream.changes,
        Stream.buffer({ capacity: 1, strategy: 'sliding' }),
        Stream.mapError(fail)
      ),
    show: ({ issue }) =>
      Effect.gen(function* () {
        const runs = yield* listOn(issue);
        const pull = issue
          ? yield* provided(
              Effect.flatMap(Subjects, subjects =>
                subjects.handles(PullRead) ? runPullRequest(PullRead, data, issue, {}) : Effect.succeed(undefined)
              )
            )
          : undefined;
        const issues =
          issue === undefined
            ? yield* provided(findSubjects())
            : yield* Effect.forEach([...new Set([issue, pull?.number ?? issue])], n =>
                Effect.map(provided(readSubject(n)), t => ({ ...t, diff: n === pull?.number ? pull.diff : '' }))
              );
        return { issues, runs, notes: yield* readEngineErrors(store, data, runs) };
      }).pipe(Effect.mapError(fail)),
    say: ({ issue, text }) =>
      (!tracker || tracker.local
        ? provided(
            writeProposal(issue, {
              kind: 'comment',
              body: config.format?.({ verb: 'answer', input: { text } }) ?? text,
            })
          )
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
      own(PullReview, i => runPullRequest(PullReview, i.data, issue, { kind: verdict, comment: { body: text } })),
    merge: ({ issue }) => own(PullMerge, i => mergePull(i.data, issue)),
    export: ({ issue, ...to }) =>
      own(PullExport, i =>
        Effect.map(runPullRequest(PullExport, i.data, issue, { checkout: i.checkout, ...to }), result => result ?? null)
      ),
    prune: ({ apply }) => attempt(() => pruneLogs(data, apply)),
    close: ({ issue }) => own(SubjectClose, i => writeClosedIssue(i.data, issue)),
  });
  return {
    data,
    ...(config.checks && { checks: config.checks }),
    store,
    tracker: {
      readEvents: (cursor: string, columns?: readonly string[]) => provided(readSubjectEvents(cursor, columns)),
    },
    actions,
  };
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
