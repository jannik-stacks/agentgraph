import { Cache, Duration, Effect, Schema, Semaphore } from 'effect';
import { Subjects } from '../subjects.ts';
import { Applied, makeSubject, readIssueNumber } from '../event.ts';
import { type Graph } from '../folder.ts';
import { Sandbox } from '../sandbox.ts';
import { readDataDir } from '../plugin.ts';
import { Store } from '../store.ts';
import { restoreRuns } from './start.ts';
import { startArchivedRuns } from './archive.ts';
import { isRunDone } from '../workflow.ts';
import { type Services } from './execute.ts';
import type { Run, StoreError, TrackerError } from '../types.ts';

import { syncIssue, type DriveFork } from './sync.ts';

export const getGate = (gates: Map<number, Semaphore.Semaphore>, n: number) =>
  gates.get(n) ?? gates.set(n, Semaphore.makeUnsafe(1)).get(n)!;

const readIssueScan = (graph: Graph, fork?: DriveFork) =>
  Effect.gen(function* () {
    const subjects = yield* Subjects;
    const given = yield* restoreRuns;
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
    const look = (n: number, meta?: Run['meta']) =>
      syncIssue(graph, {
        issue: n,
        marked: true,
        meta,
        fork: fork && ((id, effect) => fork(id, Effect.provideService(effect, Subjects, subjects))),
        starts: given !== undefined,
      }).pipe(
        Effect.provideService(Subjects, {
          ...subjects,
          send: (request, payload, subject, operation) =>
            Effect.tap(subjects.send(request, payload, subject, operation), a =>
              Schema.is(Applied)(a) &&
              a.ok &&
              ['issue', 'pull_request', 'merge', 'label', 'push', 'rebase'].includes(a.proposal.kind)
                ? Effect.andThen(invalidate, Cache.invalidateAll(closed))
                : Effect.void
            ),
          read: subject =>
            subject.plugin === subjects.tracker.plugin ? read(readIssueNumber(subject)) : subjects.read(subject),
          find: filter =>
            Object.keys(filter).join() === 'state' && filter.state === 'open' ? listing : subjects.find(filter),
        }),
        Effect.catchTag('TrackerError', e => Effect.as(Effect.logError(`look at #${n}`, e), []))
      );
    return { all, listed, fetched, look };
  });

export const scanIssuesAndRunningRuns = (
  graph: Graph,
  meta?: Run['meta'],
  fork?: DriveFork,
  gates = new Map<number, Semaphore.Semaphore>()
): Effect.Effect<Run[], TrackerError | StoreError, Services> =>
  Effect.gen(function* () {
    const { all, listed, fetched, look } = yield* readIssueScan(graph, fork);
    yield* startArchivedRuns(graph, all);
    const runs = all.filter(r => !isRunDone(r) || r.pendingChecks || r.pendingComments);
    const open = listed.filter(t => !t.pull);
    const held = runs.map(r => readIssueNumber(r.subject));
    const issues = [...new Set([...held, ...open.map(t => t.number)])];
    const changed = (yield* Effect.forEach(issues, n => getGate(gates, n).withPermits(1)(look(n, meta)), {
      concurrency: graph.limits.parallel,
    })).flat();
    const branches = Object.entries(graph.workflows).flatMap(([name, w]) => (w.branch ? [[name, w.branch]] : []));
    yield* Effect.flatMap(Effect.zip(Sandbox, readDataDir), ([s, data]) =>
      s.removeIdleBranches({ data, branches: Object.fromEntries(branches), fetched })
    ).pipe(Effect.catch(e => Effect.logWarning('branch cleanup', e)));
    return changed;
  });
