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

export const readApplied = (run: Run) =>
  Effect.flatMap(Store, store =>
    Effect.map(Stream.runCollect(store.read(run.id)), lines => lines.flatMap(t => ('applied' in t ? [t.applied] : [])))
  );

export const findAppliedBefore = (run: Run, issue: number, key: string, proposal?: Proposal) =>
  Effect.gen(function* () {
    const traced = (yield* readApplied(run)).findLast(a => a.operation === key && a.ok);
    if (traced) return traced;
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

export const makePushReceipt = (run: Run, traced: Applied[], landed: Applied[]) => {
  const published = traced.findLast(
    a => (a.proposal.kind === 'push' || a.proposal.kind === 'rebase') && a.ok && a.id
  )?.id;
  const ok = !landed.some(a => a.proposal.kind === 'push' && !a.ok);
  return { ...run.checkout!, ok, ...(published && { published }) };
};

export const writeProposals = (
  run: Run,
  proposals: Proposal[],
  to?: number,
  checkout?: { work: Checkout; tree: string }
): Effect.Effect<Applied[], TrackerError | StoreError, Subjects | Store> =>
  Effect.gen(function* () {
    const n = readIssueNumber(run.subject);
    const pushes = proposals.filter(p => p.kind === 'push');
    const pushed: Applied[] = [];
    let thrown: TrackerError | undefined;
    for (const [i, p] of pushes.entries()) {
      const key = getOperationKey(run, n, p, `land:${i}`, checkout?.tree);
      const write = Effect.catchTag(writeOnce(run, n, key, writeSubject(n, p, checkout?.work)), 'TrackerError', e => {
        thrown = e;
        return Effect.succeed<Applied>({ proposal: p, ok: false, reason: e.message });
      });
      pushed.push(
        pushed.some(a => !a.ok) ? { proposal: p, ok: false, reason: 'push failed; not applied' } : yield* write
      );
    }
    const traced = yield* readApplied(run);
    const writes = proposals
      .filter(p => p.kind !== 'push')
      .map((proposal, i) => {
        const operation = checkout
          ? getOperationKey(run, n, proposal, `land:${pushes.length + i}`)
          : getReplyKey(run.id, findAnsweredKey(run, 'under' in proposal ? proposal.under : undefined));
        const applied = traced.findLast(a => a.operation === operation && a.ok);
        return { proposal, operation, ...(applied && { applied }) };
      });
    const { applied, error } =
      writes.length > 0
        ? yield* runSubjectRequest(SettleSubject, n, {
            writes,
            link: (yield* currentRunLinkRef) ?? { run: run.id, step: run.step },
            ...(run.replyTo && { replyTo: run.replyTo }),
            ...(to !== undefined && { to }),
            ...(checkout ? { pushed: makePushReceipt(run, traced, pushed) } : { aside: true }),
          })
        : { applied: [] };
    const settled = yield* Effect.forEach(applied, (a, i) =>
      writes[i]!.applied ? Effect.succeed(a) : writeApplied(run, a.issue ?? n, writes[i]!.operation, a)
    );
    const failed = thrown ?? error;
    if (failed) return yield* failed;
    return [...pushed, ...settled];
  }).pipe(useRunLink(run));
