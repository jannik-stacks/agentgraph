import {
  currentRunLinkRef,
  runSubjectRequest,
  SettleSubject,
  type Subjects,
  writeSubject,
  type TrackerError,
} from '../subjects.ts';
import { Effect, Stream, Struct } from 'effect';
import type { Rpc } from 'effect/rpc';
import { isRunDone, isHumanWaitStep, transition } from '../workflow.ts';
import { isParked, verbTable } from '../verbs.ts';
import { Store, StoreError } from '../store.ts';
import { type Graph } from '../folder.ts';
import type { Draft, Push } from '../proposal.ts';
import { getSha } from '../hash.ts';
import { type Applied, readIssueNumber } from '../event.ts';
import { runPendingChecks } from './check.ts';
import { getReplyKey, findUnansweredCalls, runSessionHooks } from './events.ts';
import { runStatusHooks } from './live.ts';
import { isOnSubject, type Run, type RunRecord, type Write } from '../record.ts';
import type { Checkout } from '../types.ts';
import type { Sandbox } from '../sandbox.ts';
import { makeOutcomeLine } from '../trace.ts';

export const useRunLink =
  (run: RunRecord, session = run.sessions[run.step]?.id) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.updateService(effect, currentRunLinkRef, outer =>
      outer?.run === run.id && outer.step === run.step
        ? outer
        : { run: run.id, step: run.step, ...(session && { session }) }
    );

export const runEndChecks = (graph: Graph, id: string): Effect.Effect<Run | undefined, StoreError, Sandbox | Store> =>
  Effect.gen(function* () {
    const store = yield* Store;
    if (!(yield* Effect.isSuccess(store.lock(id)))) return;
    const ended = yield* store.getRecord(id);
    if (!ended || (!ended.pendingChecks?.length && !ended.checkRequest))
      return ended && isOnSubject(ended) ? ended : undefined;
    const { run, graph: saved } = yield* runPendingChecks(graph, ended);
    const completed = !ended.checkRequest && saved.workflows[run.workflow] ? yield* writeRun(saved, run, true) : run;
    return isOnSubject(completed) ? completed : undefined;
  }).pipe(
    Effect.scoped,
    Effect.mapError(cause => (cause._tag === 'StoreError' ? cause : new StoreError({ path: id, cause })))
  );

const formatShown = (r: RunRecord) => JSON.stringify([r.status, r.step, r.waiting, r.reason]);

export const writeRun = <R extends RunRecord>(graph: Graph, given: R, publish = false) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const before = yield* store.getRecord(given.id);
    const ended = isRunDone(given) && !(before && isRunDone(before));
    const pending =
      ended &&
      findUnansweredCalls(given, yield* Stream.runCollect(store.read(given.id))).some(m => m.verb === 'answer');
    const run = {
      ...given,
      ...(ended && { pendingStatus: true as const }),
      ...(isRunDone(given) && !given.ended && { ended: new Date().toISOString() }),
      ...(pending && { pendingCalls: true as const }),
    };
    yield* store.put(run);
    if (publish || !before || formatShown(before) !== formatShown(run)) {
      const delivered = yield* runStatusHooks(graph, run, before && { status: before.status, step: before.step });
      if (delivered && isRunDone(run) && (run.pendingReplies || run.pendingStatus)) {
        const cleared = Struct.omit(run, ['pendingReplies', 'pendingStatus']) as R;
        yield* store.put(cleared);
        return cleared;
      }
    }
    return run as R;
  }).pipe(useRunLink(given));

export function runAdmission(
  graph: Graph,
  run: Run,
  input?: Parameters<typeof runSessionHooks>[2]
): Effect.Effect<{ run: Run; why: string | undefined }, StoreError, Store>;
export function runAdmission(
  graph: Graph,
  run: RunRecord,
  input?: Parameters<typeof runSessionHooks>[2]
): Effect.Effect<{ run: RunRecord; why: string | undefined }, StoreError, Store>;
export function runAdmission(graph: Graph, run: RunRecord, input: Parameters<typeof runSessionHooks>[2] = {}) {
  return Effect.gen(function* () {
    const checked = yield* runSessionHooks(graph, run, input);
    const isHuman = graph.workflows[run.workflow]!.steps.some(s => s.name === run.step && isHumanWaitStep(s));
    let next: RunRecord = checked.run;
    const isHeld = next.waiting ? 'on' in next.waiting : next.reason !== undefined || isHuman;
    if (checked.wait !== undefined && !isRunDone(next) && !(next.status === 'waiting' && isHeld))
      next = { ...next, status: 'waiting', waiting: { why: checked.wait } };
    else if (checked.wait === undefined && next.waiting && 'why' in next.waiting) {
      const { waiting: _, ...rest } = next;
      next = { ...rest, status: isHuman ? 'waiting' : 'running' };
    }
    const call = checked.wait === undefined || checked.call?.verb === 'stop' ? checked.call : undefined;
    const outcome = call && verbTable[call.verb].apply(next, call.input);
    if (outcome) {
      next = transition(graph.workflows[run.workflow]!, next, outcome);
      yield* (yield* Store).trace(run.id, makeOutcomeLine(run.step, outcome, next));
    }
    return { run: yield* writeRun(graph, next), why: checked.wait ?? checked.call?.input.why };
  });
}

export const pickMovedRun = (current: Run, moved: Run) => {
  const { waiting: _waiting, retried: _retried, reason: _reason, ...rest } = moved;
  return isParked(current) && isParked(moved) ? rest : moved;
};

export const writeAppliedTrace = (id: string, step: string, applied: Applied[]) =>
  Effect.flatMap(Store, store =>
    store.trace(id, ...applied.filter(a => !a.operation).map(a => ({ at: new Date().toISOString(), step, applied: a })))
  );

export const getOperationKey = (run: Run, issue: number, proposal: typeof Draft.Type, slot: string, tree?: string) =>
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
  Effect.flatMap(Store, s => {
    const recorded = { ...applied, operation: key, issue };
    return Effect.as(s.trace(run.id, { at: new Date().toISOString(), step: run.step, applied: recorded }), recorded);
  });

export const readApplied = (run: Run) =>
  Effect.flatMap(Store, store =>
    Effect.map(Stream.runCollect(store.read(run.id)), lines => lines.flatMap(t => ('applied' in t ? [t.applied] : [])))
  );

export const findAppliedBefore = (run: Run, key: string) =>
  Effect.map(readApplied(run), applied => applied.findLast(a => a.operation === key && a.ok));

export const writeOnce = (
  run: Run,
  issue: number,
  key: string,
  write: Effect.Effect<Applied, TrackerError | StoreError, Subjects | Store>
) =>
  Effect.gen(function* () {
    const before = yield* findAppliedBefore(run, key);
    if (before) return before;
    const marked = Effect.updateService(write, currentRunLinkRef, link => link && { ...link, operation: key });
    return yield* writeApplied(run, issue, key, yield* marked);
  });

export const findPublished = (traced: Applied[]) =>
  traced.findLast(a => (a.proposal.kind === 'push' || a.proposal.kind === 'rebase') && a.ok && a.id)?.id;

const makePushReceipt = (run: Run, traced: Applied[], landed: Applied[]) => {
  const published = findPublished(traced);
  const ok = !landed.some(a => a.proposal.kind === 'push' && !a.ok);
  return { ...run.checkout!, ok, ...(published && { published }) };
};

export const writeProposals = (
  run: Run,
  pushes: readonly (typeof Push.Type)[],
  plan: readonly (typeof Write.Type)[],
  checkout?: { work: Checkout; tree: string }
): Effect.Effect<
  { applied: Applied[]; start: Rpc.Success<typeof SettleSubject>['start'] },
  TrackerError | StoreError,
  Subjects | Store
> =>
  Effect.gen(function* () {
    const n = readIssueNumber(run.subject);
    const pushed: Applied[] = [];
    let thrown: TrackerError | undefined;
    for (const [i, p] of pushes.entries()) {
      const key = getOperationKey(run, n, p, `land:${i}`, checkout?.tree);
      const write = writeSubject(run.subject, p, checkout?.work);
      const sent = Effect.catchTag(writeOnce(run, n, key, write), 'TrackerError', e => {
        thrown = e;
        return Effect.succeed<Applied>({ proposal: p, ok: false, reason: e.message });
      });
      pushed.push(
        pushed.some(a => !a.ok) ? { proposal: p, ok: false, reason: 'push failed; not applied' } : yield* sent
      );
    }
    const writes = plan.map((w, i) => ({
      ...w,
      operation: checkout
        ? getOperationKey(run, n, w.proposal, `land:${pushes.length + i}`)
        : (w.operation ?? getReplyKey(run.id, w.answers)),
    }));
    const replies = checkout
      ? []
      : [...new Set(writes.map(w => w.answers))].map(a => {
          const on = writes.find(w => w.answers === a && w.on)?.on;
          return { ...(a && { answers: a }), ...(on && { on }), operation: getReplyKey(run.id, a) };
        });
    const keys = [...writes, ...replies].map(w => w.operation);
    const recorded = yield* readApplied(run);
    const traced = recorded.filter(a => a.ok && keys.some(k => a.operation?.startsWith(k)));
    const link = (yield* currentRunLinkRef) ?? { run: run.id, step: run.step };
    const sent =
      writes.length > 0
        ? yield* runSubjectRequest(SettleSubject, run.subject, {
            writes,
            traced,
            link,
            ...(replies.length > 0 && { replies }),
            ...(checkout ? { pushed: makePushReceipt(run, recorded, pushed) } : { aside: true }),
          })
        : { applied: [], start: [] };
    const settled = yield* Effect.forEach(sent.applied, a =>
      !a.operation || traced.some(t => t.operation === a.operation)
        ? Effect.succeed(a)
        : writeApplied(run, a.issue ?? n, a.operation, a)
    );
    const failed = thrown ?? sent.error;
    if (failed) return yield* failed;
    return { applied: [...pushed, ...settled], start: sent.start };
  }).pipe(useRunLink(run));
