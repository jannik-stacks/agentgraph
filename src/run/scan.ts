import { Cache, Duration, Effect, Option, Schema, Semaphore } from 'effect';
import type { Rpc } from 'effect/rpc';
import { readInbox, writeInboxAcks } from './inbox.ts';
import { findSubjects, RestoreRuns, Subjects, WriteIssues } from '../subjects.ts';
import { Applied, type Event, type Issue, makeSubject, readIssueNumber } from '../event.ts';
import { type Graph } from '../folder.ts';
import { Sandbox } from '../sandbox.ts';
import { isAgentBranch } from '../git.ts';
import { Store } from '../store.ts';
import { startRun } from './start.ts';
import { isRunDone, isTemplateBranch } from '../workflow.ts';
import { makeEventWithCall } from '../verbs.ts';
import { type Services } from './execute.ts';
import { findRunPull } from './pull/branch.ts';
import { isInScope, findTriggerColumns, findSettledRuns, makeColumnTrust, pickNewest } from './events.ts';
import type { Run, StoreError, TrackerError } from '../types.ts';

import { issueDebounceMs, syncIssue, type DriveFork } from './sync.ts';

const getGate = (gates: Map<number, Semaphore.Semaphore>, n: number) => {
  const gate = gates.get(n) ?? Semaphore.makeUnsafe(1);
  gates.set(n, gate);
  return gate;
};

const readIssueScan = (
  graph: Graph,
  debounce: number,
  fork?: DriveFork,
  poll: { cursor: string; latest: Effect.Effect<Event[], TrackerError> } | undefined = undefined
) =>
  Effect.gen(function* () {
    const subjects = yield* Subjects;
    const given =
      (yield* Effect.flatMap(Store, s => s.listRecords())).length || !subjects.handles(RestoreRuns)
        ? []
        : yield* subjects
            .send(RestoreRuns, undefined)
            .pipe(Effect.catchTag('TrackerError', e => Effect.as(Effect.logWarning('restore runs', e), undefined)));
    for (const run of given ?? []) yield* startRun({ ...run, sessions: {} });
    const [listing, invalidate] = yield* Effect.cachedInvalidateWithTTL(
      subjects.find({ state: 'open' }),
      Duration.infinity
    );
    const listed = yield* listing;
    const fetched = [...listed];
    const readFresh = (n: number) =>
      subjects.read(makeSubject(subjects.tracker, n)).pipe(Effect.tap(t => Effect.sync(() => fetched.push(t))));
    const closed = yield* Cache.make({ lookup: readFresh, capacity: Number.MAX_SAFE_INTEGER });
    const read = (n: number) => (listed.some(t => t.number === n) ? readFresh(n) : Cache.get(closed, n));
    const all = yield* Effect.flatMap(Store, s => s.list());
    const cursor =
      poll?.cursor ??
      (all.length
        ? new Date(
            Date.parse(all.flatMap(r => [r.started, r.eventCursor ?? r.started]).toSorted()[0]!) - debounce
          ).toISOString()
        : '');
    const columns = findTriggerColumns(graph);
    const latest = yield* Effect.cached(poll?.latest ?? subjects.events(cursor, columns));
    const history = cursor && !poll ? yield* Effect.cached(subjects.events('', columns)) : latest;
    const deferred = new Set<number>();
    const look = (n: number, meta?: Run['meta']) =>
      syncIssue(graph, {
        issue: n,
        marked: true,
        debounce,
        meta,
        fork: fork && ((id, effect) => fork(id, Effect.provideService(effect, Subjects, subjects))),
        defer: n => deferred.add(n),
        starts: given !== undefined,
      }).pipe(
        Effect.provideService(Subjects, {
          ...subjects,
          send: (request, payload, subject, operation) =>
            Effect.tap(subjects.send(request, payload, subject, operation), sent =>
              (request._tag === WriteIssues._tag ? (sent as Rpc.Success<typeof WriteIssues>).applied : [sent]).some(
                (a: unknown) =>
                  Schema.is(Applied)(a) &&
                  a.ok &&
                  ['issue', 'pull_request', 'merge', 'label', 'push', 'rebase'].includes(a.proposal.kind)
              )
                ? Effect.andThen(invalidate, Cache.invalidateAll(closed))
                : Effect.void
            ),
          read: subject =>
            subject.plugin === subjects.tracker.plugin ? read(readIssueNumber(subject)) : subjects.read(subject),
          find: filter =>
            Object.keys(filter).join() === 'state' && filter.state === 'open' ? listing : subjects.find(filter),
          events: at => Effect.map(at < cursor ? history : latest, events => events.filter(m => m.at > at)),
        }),
        Effect.catchTag('TrackerError', e => Effect.as(Effect.logError(`look at #${n}`, e), []))
      );
    return { all, listed, latest, fetched, look, deferred, read };
  });

export const scanIssuesAndRunningRuns = (
  graph: Graph,
  meta?: Run['meta'],
  fork?: DriveFork,
  gates = new Map<number, Semaphore.Semaphore>()
): Effect.Effect<Run[], TrackerError | StoreError, Services> =>
  Effect.gen(function* () {
    const { all, listed, latest, fetched, look } = yield* readIssueScan(graph, 0, fork);
    const runs = all.filter(r => !isRunDone(r) || r.pendingChecks);
    const from = pickNewest(...all.map(r => r.started));
    const open = listed.filter(t => !t.pull && isInScope(graph, t));
    const recent = from === undefined ? [] : (yield* latest).filter(m => Date.parse(m.at) > Date.parse(from));
    const requested = recent.filter(m => makeEventWithCall(graph, m).call !== undefined).map(m => m.issue);
    const ended = Object.values(graph.workflows)
      .filter(w => w.on.feedback)
      .flatMap(w => findSettledRuns(graph, w, all));
    const held = [...runs, ...ended].map(r => readIssueNumber(r.subject));
    const issues = [...new Set([...held, ...requested, ...open.map(t => t.number)])];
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
      return !!template && isTemplateBranch(template, branch, readIssueNumber(r.subject));
    };
    const cleanBranch = (branch: string, using: Run[]) =>
      Effect.gen(function* () {
        const current = yield* Effect.flatMap(Store, s => s.list());
        if (current.filter(uses(branch)).some(r => !isRunDone(r) || r.pendingChecks)) return;
        const isLanded = (t: Issue) => t.state === 'merged' && t.pull?.branch === branch;
        const pull = (
          fetched.find(isLanded) ??
          (yield* findSubjects({ branch }).pipe(
            Effect.catch(e => Effect.as(Effect.logWarning(`1 skipped PR lookup ${branch}`, e), []))
          )).find(isLanded)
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
      yield* [...new Set(using.map(r => readIssueNumber(r.subject)))].reduce(
        (effect, n) => getGate(gates, n).withPermits(1)(effect),
        cleanBranch(branch, using)
      );
    }
    return changed;
  });

export const scanInbox = (
  graph: Graph,
  data: string,
  fork: DriveFork | undefined,
  gates: NonNullable<Parameters<typeof scanIssuesAndRunningRuns>[3]>
) =>
  Effect.gen(function* () {
    const { pending } = readInbox(data);
    const trust = makeColumnTrust(graph);
    const events = pending.map(p => trust(p.event)).toSorted((a, b) => a.at.localeCompare(b.at));
    if (!events.length) return;
    const trusted = events.filter(m => m.trusted);
    const issues = new Set(trusted.map(m => m.issue));
    const owners = new Map<number, number[]>();
    const done = new Set<number>();
    yield* Effect.gen(function* () {
      const scan = yield* Effect.cached(
        readIssueScan(graph, issueDebounceMs, fork, { cursor: events[0]!.at, latest: Effect.succeed(events) })
      );
      if (trusted.length) {
        const { all, listed, fetched, read } = yield* scan;
        yield* Effect.forEach(
          [...issues].filter(n => !listed.some(t => t.number === n)),
          read,
          { concurrency: graph.limits.parallel }
        );
        for (const r of all) {
          const pull = findRunPull(graph.workflows[r.workflow], r, fetched)?.number;
          if (pull === undefined || !issues.has(pull)) continue;
          const n = readIssueNumber(r.subject);
          owners.set(pull, [...(owners.get(pull) ?? []), n]);
          issues.add(n);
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
            .pipe(Effect.tap(result => Effect.sync(() => Option.isSome(result) && !result.value && done.add(n)))),
        { concurrency: graph.limits.parallel }
      );
    }).pipe(Effect.catchTag('TrackerError', e => Effect.logError(e)));
    yield* writeInboxAcks(
      data,
      pending
        .filter(
          ({ event }) =>
            !trust(event).trusted || [event.issue, ...(owners.get(event.issue) ?? [])].every(n => done.has(n))
        )
        .map(p => p.key)
    );
  });
