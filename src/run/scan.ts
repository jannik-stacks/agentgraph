import { Duration, Effect, Option, Semaphore, Stream } from 'effect';
import { Tracker, findBranchPull, isAgentBranch } from '../tracker.ts';
import type { Event, Issue } from '../event.ts';
import { type Graph } from '../folder.ts';
import { Sandbox } from '../sandbox.ts';
import { Store } from '../store.ts';
import { isRunDone, isTemplateBranch } from '../workflow.ts';
import { makeEventWithCall } from '../verbs.ts';
import { type Services } from './execute.ts';
import { formatRunBranch, isInScope, isBoardGraph, findSettledRuns, pickNewest } from './events.ts';
import type { Run, StoreError, TrackerError } from '../types.ts';

import { issueDebounceMs, syncIssue } from './sync.ts';

const getGate = (gates: Map<number, Semaphore.Semaphore>, n: number) => {
  const gate = gates.get(n) ?? Semaphore.makeUnsafe(1);
  gates.set(n, gate);
  return gate;
};

const readIssueScan = (
  graph: Graph,
  debounce: number,
  fork?: Parameters<typeof syncIssue>[5],
  poll: { cursor: string; latest: Effect.Effect<Event[], TrackerError> } | undefined = undefined
) =>
  Effect.gen(function* () {
    const tracker = yield* Tracker;
    const [listing, invalidate] = yield* Effect.cachedInvalidateWithTTL(
      tracker.issues({ state: 'open' }),
      Duration.infinity
    );
    const listed = yield* listing;
    const fetched = [...listed];
    const readFresh = (n: number) => tracker.issue(n).pipe(Effect.tap(t => Effect.sync(() => fetched.push(t))));
    const closed = new Map<number, ReturnType<typeof readFresh>>();
    const read = (n: number) => {
      if (listed.some(t => t.number === n)) return readFresh(n);
      const once = closed.get(n) ?? Effect.runSync(Effect.cached(readFresh(n)));
      closed.set(n, once);
      return once;
    };
    const all = yield* Effect.flatMap(Store, s => s.list());
    const cursor =
      poll?.cursor ??
      (all.length
        ? new Date(
            Date.parse(all.flatMap(r => [r.started, r.eventCursor ?? r.started]).toSorted()[0]!) - debounce
          ).toISOString()
        : '');
    const boards = isBoardGraph(graph);
    const latest = yield* Effect.cached(poll?.latest ?? Stream.runCollect(tracker.since(cursor, boards)));
    const history = cursor && !poll ? yield* Effect.cached(Stream.runCollect(tracker.since('', boards))) : latest;
    const deferred = new Set<number>();
    const look = (n: number, meta?: Run['meta']) =>
      syncIssue(
        graph,
        n,
        true,
        debounce,
        meta,
        fork && ((id, effect) => fork(id, Effect.provideService(effect, Tracker, tracker))),
        n => deferred.add(n)
      ).pipe(
        Effect.provideService(Tracker, {
          ...tracker,
          issue: read,
          issues: filter =>
            filter?.state === 'open' &&
            !filter.labels?.length &&
            filter.parent === undefined &&
            filter.branch === undefined
              ? listing
              : tracker.issues(filter),
          since: at => Stream.fromIterableEffect(at < cursor ? history : latest).pipe(Stream.filter(m => m.at > at)),
          apply: (...args) =>
            tracker.apply(...args).pipe(
              Effect.tap(a =>
                a.ok && ['issue', 'pull_request', 'merge', 'label', 'push', 'rebase'].includes(a.proposal.kind)
                  ? Effect.andThen(
                      invalidate,
                      Effect.sync(() => closed.clear())
                    )
                  : Effect.void
              )
            ),
        }),
        Effect.catchTag('TrackerError', e => Effect.as(Effect.logError(`look at #${n}`, e), []))
      );
    return { all, listed, latest, fetched, look, deferred, read };
  });

export const scanIssuesAndRunningRuns = (
  graph: Graph,
  debounce = 0,
  meta?: Run['meta'],
  fork?: Parameters<typeof syncIssue>[5],
  gates = new Map<number, Semaphore.Semaphore>()
): Effect.Effect<Run[], TrackerError | StoreError, Services> =>
  Effect.gen(function* () {
    const tracker = yield* Tracker;
    const { all, listed, latest, fetched, look } = yield* readIssueScan(graph, debounce, fork);
    const runs = all.filter(r => !isRunDone(r) || r.pendingChecks);
    const from = pickNewest(...all.map(r => r.started));
    const open = listed.filter(t => !t.pull && isInScope(graph, t));
    const recent =
      from === undefined ? [] : (yield* latest).filter(m => Date.parse(m.at) > Date.parse(from) - debounce);
    const requested = recent.filter(m => makeEventWithCall(graph, m).call !== undefined).map(m => m.issue);
    const ended = Object.values(graph.workflows)
      .filter(w => w.on.feedback)
      .flatMap(w => findSettledRuns(graph, w, all));
    const issues = [
      ...new Set([...runs.map(r => r.issue), ...ended.map(r => r.issue), ...requested, ...open.map(t => t.number)]),
    ];
    const changed = (yield* Effect.forEach(issues, n => getGate(gates, n).withPermits(1)(look(n, meta)), {
      concurrency: graph.limits.parallel,
    })).flat();
    const kept = yield* Effect.flatMap(Store, s => s.list());
    const sandbox = yield* Sandbox;
    const branches = yield* sandbox
      .readBranches()
      .pipe(Effect.catch(e => Effect.as(Effect.logWarning('local branches', e), [])));
    const uses = (branch: string) => (r: Run) => {
      if (r.checkout) return r.checkout.branch === branch;
      const template = graph.workflows[r.workflow]?.branch;
      return !!template && isTemplateBranch(template, branch, r.issue);
    };
    const cleanBranch = (branch: string, using: Run[]) =>
      Effect.gen(function* () {
        const current = yield* Effect.flatMap(Store, s => s.list());
        if (current.filter(uses(branch)).some(r => !isRunDone(r) || r.pendingChecks)) return;
        const isLanded = (t: Issue) => t.state === 'merged' && t.pull?.branch === branch;
        const pull = (
          fetched.find(isLanded) ??
          (yield* tracker
            .issues({ branch })
            .pipe(Effect.catch(e => Effect.as(Effect.logWarning(`1 skipped PR lookup ${branch}`, e), [])))).find(
            isLanded
          )
        )?.pull;
        yield* sandbox
          .removeBranch(
            branch,
            using.some(r => !r.checkout)
              ? undefined
              : (pull?.base ?? using.reduce((a, b) => (a.started > b.started ? a : b)).checkout!.base),
            pull?.head
          )
          .pipe(Effect.catch(e => Effect.logWarning(`checkout cleanup ${branch}`, e)));
      });
    for (const branch of branches.filter(isAgentBranch)) {
      const using = kept.filter(uses(branch));
      if (!using.length) continue;
      yield* [...new Set(using.map(r => r.issue))].reduce(
        (effect, n) => getGate(gates, n).withPermits(1)(effect),
        cleanBranch(branch, using)
      );
    }
    return changed;
  });

export const scanTrackerEvents = (
  graph: Graph,
  cursor: string,
  fork: Parameters<typeof syncIssue>[5],
  gates: NonNullable<Parameters<typeof scanIssuesAndRunningRuns>[4]>,
  due: Map<number, string>
) =>
  Effect.gen(function* () {
    const tracker = yield* Tracker;
    const events = yield* Stream.runCollect(tracker.since(cursor, isBoardGraph(graph)));
    const trusted = events.filter(m => m.trusted);
    yield* Effect.gen(function* () {
      const lower = [cursor, ...due.values()].toSorted()[0]!;
      const latest =
        lower === cursor ? Effect.succeed(events) : Stream.runCollect(tracker.since(lower, isBoardGraph(graph)));
      const scan = yield* Effect.cached(readIssueScan(graph, issueDebounceMs, fork, { cursor: lower, latest }));
      const issues = new Set([...trusted.map(m => m.issue), ...due.keys()]);
      if (trusted.length) {
        const { all, listed, fetched, read } = yield* scan;
        yield* Effect.forEach(
          [...issues].filter(n => !listed.some(t => t.number === n)),
          read,
          { concurrency: graph.limits.parallel }
        );
        for (const r of all) {
          const w = graph.workflows[r.workflow];
          const pull = findBranchPull(fetched, formatRunBranch(w, r, fetched))?.number;
          if (pull !== undefined && issues.has(pull)) issues.add(r.issue);
        }
      }
      yield* Effect.forEach(
        issues,
        n =>
          getGate(gates, n)
            .withPermitsIfAvailable(1)(
              Effect.gen(function* () {
                const { look, deferred } = yield* scan;
                yield* look(n);
                return deferred.has(n);
              })
            )
            .pipe(
              Effect.tap(result =>
                Effect.sync(() => {
                  if (Option.isSome(result) && !result.value) due.delete(n);
                  else due.set(n, due.get(n) ?? cursor);
                })
              )
            ),
        { concurrency: graph.limits.parallel }
      );
    }).pipe(Effect.catchTag('TrackerError', e => Effect.logError(e)));
    return pickNewest(cursor, ...events.map(m => m.at)) ?? cursor;
  });
