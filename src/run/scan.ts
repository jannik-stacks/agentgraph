import { runStoredRestart } from './restart.ts';
import { findUntakenCalls } from '../verbs.ts';
import { Cache, Effect, Semaphore, Stream } from 'effect';
import { makeOpenListing, Subjects, type TrackerError } from '../subjects.ts';
import { makeSubject, readIssueNumber, type Subject } from '../event.ts';
import { type Graph } from '../folder.ts';
import { Sandbox } from '../sandbox.ts';
import { readDataDir } from '../plugin.ts';
import { isLockHeld, Store, StoreError } from '../store.ts';
import { startArchivedRuns } from './archive.ts';
import { isRunDone, readBranchTemplates } from '../workflow.ts';
import { type Services } from './execute.ts';
import { isOnSubject, type Run, type RunRecord } from '../record.ts';
import { runSteps } from './steps.ts';
import { readRunGraph } from './definition.ts';
import { startPendingRun } from './start.ts';
import { runEndChecks } from './settle.ts';

import { syncIssue, type DriveFork } from './sync.ts';

const isBusy = (id: string) => (e: { _tag: string; busy?: boolean; message?: string }) =>
  e._tag === 'TrackerError' && e.busy === true && e.message === `run ${id} is busy`;

export const getGate = (gates: Map<string, Semaphore.Semaphore>, subject: Subject) => {
  const key = JSON.stringify([subject.plugin, subject.id]);
  return gates.get(key) ?? gates.set(key, Semaphore.makeUnsafe(1)).get(key)!;
};

const readIssueScan = (graph: Graph, fork?: DriveFork) =>
  Effect.gen(function* () {
    const subjects = yield* Subjects;
    const fetched: Effect.Success<ReturnType<typeof subjects.find>> = [];
    const readFresh = (n: number) =>
      subjects.read(makeSubject(subjects.tracker, n)).pipe(Effect.tap(t => Effect.sync(() => fetched.push(t))));
    const closed = yield* Cache.make({ lookup: readFresh, capacity: Number.MAX_SAFE_INTEGER });
    const { listing, cached } = yield* makeOpenListing(Cache.invalidateAll(closed));
    const listed = yield* listing;
    fetched.unshift(...listed);
    const read = (n: number) => (listed.some(t => t.number === n) ? readFresh(n) : Cache.get(closed, n));
    const records = yield* Effect.flatMap(Store, store => store.listRecords());
    for (const run of records.filter(run => !isOnSubject(run) && run.checkRequest)) yield* runEndChecks(graph, run.id);
    let restarted = false;
    for (const parent of records.filter(
      run => run.subject?.plugin === subjects.tracker.plugin && (run.workspace || run.opener) && !run.archived
    )) {
      const restart = findUntakenCalls(
        yield* Effect.flatMap(Store, store => Stream.runCollect(store.read(parent.id)))
      ).find(call => call.verb === 'restart');
      if (restart) {
        yield* runStoredRestart(graph, restart).pipe(Effect.catchIf(isBusy(parent.id), () => Effect.void));
        restarted = true;
      }
    }
    const all = (restarted ? yield* Effect.flatMap(Store, store => store.list()) : records.filter(isOnSubject)).filter(
      run => run.subject.plugin === subjects.tracker.plugin
    );
    const look = (n: number) =>
      syncIssue(graph, {
        issue: n,
        marked: true,
        listing,
        fork: fork && ((id, effect) => fork(id, Effect.provideService(effect, Subjects, cached))),
      }).pipe(
        Effect.provideService(Subjects, {
          ...cached,
          read: subject =>
            subject.plugin === subjects.tracker.plugin ? read(readIssueNumber(subject)) : subjects.read(subject),
          find: filter =>
            Object.keys(filter).join() === 'state' && filter.state === 'open' ? listing : subjects.find(filter),
        }),
        Effect.catchTag('TrackerError', e => Effect.as(Effect.logError(`look at #${n}`, e), []))
      );
    return { all, listed, fetched, look, tracker: subjects.tracker };
  });

export const scanIssuesAndRunningRuns = (
  graph: Graph,
  fork?: DriveFork,
  gates = new Map<string, Semaphore.Semaphore>()
): Effect.Effect<Run[], TrackerError | StoreError, Services> =>
  Effect.gen(function* () {
    const { all, listed, fetched, look, tracker } = yield* readIssueScan(graph, fork);
    yield* startArchivedRuns(graph, all);
    const runs = all.filter(r => !isRunDone(r) || r.pendingChecks || r.pendingCalls || r.checkRequest);
    const open = listed.filter(t => !t.pull);
    const held = runs.map(r => readIssueNumber(r.subject));
    const issues = [...new Set([...held, ...open.map(t => t.number)])];
    const gate = (n: number) => getGate(gates, makeSubject(tracker, n)).withPermits(1);
    const changed = (yield* Effect.forEach(issues, n => gate(n)(look(n)), {
      concurrency: graph.limits.parallel,
    })).flat();
    yield* Effect.flatMap(Effect.zip(Sandbox, readDataDir), ([s, data]) =>
      s.removeIdleBranches({ data, branches: readBranchTemplates(graph.workflows), fetched })
    ).pipe(Effect.catch(e => Effect.logWarning('branch cleanup', e)));
    return changed;
  });

export const scanStoredRuns = (graph: Graph) =>
  Effect.gen(function* () {
    const store = yield* Store;
    for (const parent of (yield* store.listRecords()).filter(run => !run.subject && !run.archived)) {
      if (parent.pendingChecks?.length || parent.checkRequest) yield* runEndChecks(graph, parent.id);
      const restart = findUntakenCalls(yield* Stream.runCollect(store.read(parent.id))).find(
        call => call.verb === 'restart'
      );
      if (restart) yield* runStoredRestart(graph, restart).pipe(Effect.catchIf(isBusy(parent.id), () => Effect.void));
    }
    yield* startArchivedRuns(
      graph,
      (yield* store.listRecords()).filter(run => !run.subject)
    );
    const runs = (yield* store.listRecords()).filter(
      run => !run.subject && !run.archived && (!isRunDone(run) || run.pendingStart)
    );
    const changed: RunRecord[] = [];
    for (const listed of runs) {
      const run = listed.pendingStart ? yield* startPendingRun(graph, listed) : listed;
      if (!run) continue;
      const saved = yield* readRunGraph(graph, run);
      const workflow = saved.workflows[run.workflow];
      if (!workflow) return yield* new StoreError({ path: run.id, cause: new Error(`no workflow ${run.workflow}`) });
      const result = yield* runSteps(workflow, run, saved).pipe(
        Effect.catchIf(isLockHeld, () => Effect.succeed(undefined))
      );
      if (result?.drove) changed.push(result.run);
    }
    return changed;
  });
