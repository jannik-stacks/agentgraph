import {
  currentRunLinkRef,
  FindWrite,
  runSubjectRequest,
  SettleSubject,
  type Subjects,
  writeSubject,
  type TrackerError,
} from '../subjects.ts';
import { Effect, Stream } from 'effect';
import { isRunDone } from '../workflow.ts';
import { isParked } from '../verbs.ts';
import { Store, readLockedRun, type StoreError } from '../store.ts';
import { type Graph, makeRunGraph } from '../folder.ts';
import type { Proposal } from '../proposal.ts';
import { getSha } from '../hash.ts';
import { type Applied, findAnsweredKey, readIssueNumber } from '../event.ts';
import type { Services } from './execute.ts';
import { runChecksOnEndedRun } from './check.ts';
import { getReplyKey, findUnansweredCalls } from './events.ts';
import { runStatusHooks } from './live.ts';
import type { Checkout, Run } from '../types.ts';

export const useRunLink =
  (run: Run, session = run.sessions[run.step]?.id) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.updateService(effect, currentRunLinkRef, outer =>
      outer?.run === run.id && outer.step === run.step
        ? outer
        : { run: run.id, step: run.step, ...(session && { session }) }
    );

export const runEndChecks = (graph: Graph, id: string): Effect.Effect<Run | undefined, StoreError, Services> =>
  Effect.gen(function* () {
    const store = yield* Store;
    const ended = yield* readLockedRun(id);
    if (!ended?.pendingChecks?.length) return ended;
    let run = ended;
    yield* runChecksOnEndedRun(makeRunGraph(graph, ended), ended, ended.pendingChecks, {
      settled: name => {
        const { pendingChecks: before = [], ...rest } = run;
        const left = before.filter(n => n !== name);
        run = { ...rest, ...(left.length > 0 && { pendingChecks: left }) };
        return store.put(run);
      },
    });
    return graph.workflows[run.workflow] ? yield* writeRun(graph, run, true) : run;
  }).pipe(Effect.scoped);

const formatShown = (r: Run) => JSON.stringify([r.status, r.step, r.waiting, r.reason]);

export const writeRun = (graph: Graph, given: Run, publish = false) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const before = yield* store.get(given.id);
    const ended = isRunDone(given) && !(before && isRunDone(before));
    const pending =
      ended &&
      findUnansweredCalls(given, yield* Stream.runCollect(store.read(given.id))).some(m => m.call?.verb === 'answer');
    const run = {
      ...given,
      ...(isRunDone(given) && !given.ended && { ended: new Date().toISOString() }),
      ...(pending && { pendingComments: true as const }),
    };
    yield* store.put(run);
    if (publish || !before || formatShown(before) !== formatShown(run))
      yield* runStatusHooks(graph, run, before && { status: before.status, step: before.step });
    return run;
  }).pipe(useRunLink(given));

export const pickMovedRun = (current: Run, moved: Run) => {
  const { waiting: _waiting, retried: _retried, reason: _reason, ...rest } = moved;
  return isParked(current) && isParked(moved) ? rest : moved;
};

export const writeAppliedTrace = (id: string, step: string, applied: Applied[]) =>
  Effect.flatMap(Store, store =>
    store.trace(id, ...applied.filter(a => !a.operation).map(a => ({ at: new Date().toISOString(), step, applied: a })))
  );

export const getOperationKey = (run: Run, issue: number, proposal: Proposal, slot: string, tree?: string) =>
  getSha(
    JSON.stringify([
      run.id,
      run.step,
      run.tries,
      run.rounds,
      issue,
      slot,
      Object.entries(proposal).toSorted(([a], [b]) => a.localeCompare(b)),
      tree,
    ])
  );

const writeApplied = (run: Run, issue: number, key: string, applied: Applied) =>
  Effect.flatMap(Store, store => {
    const recorded = { ...applied, operation: key, issue };
    return Effect.as(
      store.trace(run.id, { at: new Date().toISOString(), step: run.step, applied: recorded }),
      recorded
    );
  });

export const findAppliedBefore = (run: Run, issue: number, key: string, proposal?: Proposal) =>
  Effect.gen(function* () {
    const lines = yield* Stream.runCollect((yield* Store).read(run.id));
    const traced = lines.findLast(t => 'applied' in t && t.applied.operation === key && t.applied.ok);
    if (traced && 'applied' in traced) return traced.applied;
    const posted = proposal && (yield* runSubjectRequest(FindWrite, issue, { proposal }, key));
    return posted && (yield* writeApplied(run, issue, key, posted));
  });

export const writeOnce = (
  run: Run,
  issue: number,
  key: string,
  write: Effect.Effect<Applied, TrackerError | StoreError, Subjects | Store>
) =>
  Effect.gen(function* () {
    const before = yield* findAppliedBefore(run, issue, key);
    if (before) return before;
    const marked = Effect.updateService(write, currentRunLinkRef, link => link && { ...link, operation: key });
    return yield* writeApplied(run, issue, key, yield* marked);
  });

export const makePushReceipt = (run: Run, tree: string, ok: boolean) => ({ ...run.checkout!, tree, ok });

export const writeProposals = (
  run: Run,
  proposals: Proposal[],
  to?: number,
  checkout?: { work: Checkout; tree: string }
): Effect.Effect<Applied[], TrackerError | StoreError, Subjects | Store> =>
  Effect.gen(function* () {
    const n = readIssueNumber(run.subject);
    const pushed: Applied[] = [];
    let thrown: TrackerError | undefined;
    for (const [i, p] of proposals.filter(p => p.kind === 'push').entries()) {
      const key = getOperationKey(run, n, p, `push:${i}`, checkout?.tree);
      const write = Effect.catchTag(writeOnce(run, n, key, writeSubject(n, p, checkout?.work)), 'TrackerError', e => {
        thrown = e;
        return Effect.succeed<Applied>({ proposal: p, ok: false, reason: e.message });
      });
      pushed.push(
        pushed.some(a => !a.ok) ? { proposal: p, ok: false, reason: 'push failed; not applied' } : yield* write
      );
    }
    const writes = proposals
      .filter(p => p.kind !== 'push')
      .map((proposal, i) => ({
        proposal,
        operation: checkout
          ? getOperationKey(run, n, proposal, `land:${i}`)
          : getReplyKey(run.id, findAnsweredKey(run, 'under' in proposal ? proposal.under : undefined)),
      }));
    const ok = pushed.every(a => a.ok);
    const before = yield* Effect.forEach(writes, w => findAppliedBefore(run, n, w.operation));
    const left = writes.filter((_, i) => !before[i]);
    const settle = runSubjectRequest(SettleSubject, n, {
      writes: left,
      link: (yield* currentRunLinkRef) ?? { run: run.id, step: run.step },
      ...(run.replyTo && { replyTo: run.replyTo }),
      ...(to !== undefined && { to }),
      ...(checkout ? { pushed: makePushReceipt(run, checkout.tree, ok) } : { aside: true }),
    });
    const { applied, error } = left.length > 0 ? yield* settle : { applied: [] };
    const traced = yield* Effect.forEach(applied, (a, i) => writeApplied(run, a.issue ?? n, left[i]!.operation, a));
    const failed = thrown ?? error;
    if (failed) return yield* failed;
    let next = 0;
    return [...pushed, ...before.map(a => a ?? traced[next++]!)];
  }).pipe(useRunLink(run));
