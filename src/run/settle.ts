import { currentRunLinkRef, FindWrite, runSubjectRequest, type Subjects, writeSubject } from '../subjects.ts';
import { randomUUID } from 'node:crypto';
import { Effect, Stream } from 'effect';
import { isRunDone } from '../workflow.ts';
import { isParked } from '../verbs.ts';
import { Store, readLockedRun } from '../store.ts';
import { type Graph, makeRunGraph } from '../folder.ts';
import type { Proposal } from '../proposal.ts';
import { getSha } from '../hash.ts';
import { type Applied, readIssueNumber } from '../event.ts';
import type { Services } from './execute.ts';
import { runChecksOnEndedRun } from './check.ts';
import { formatEventKey, getReplyKey, findUnansweredCalls } from './events.ts';
import { runStatusHooks } from './live.ts';
import type { Checkout, Run, StoreError, TrackerError } from '../types.ts';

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
    return graph.workflows[run.workflow] ? yield* writeRun(graph, run) : run;
  }).pipe(Effect.scoped);

const formatShown = (r: Run) => JSON.stringify([r.status, r.step, r.waiting, r.reason]);

export const writeRun = (graph: Graph, given: Run) =>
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
    if (!before || formatShown(before) !== formatShown(run))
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
    const traced = lines.findLast(
      t =>
        'applied' in t &&
        t.applied.operation === key &&
        t.applied.ok &&
        (proposal?.kind !== 'comment' ||
          (t.applied.issue === issue &&
            t.applied.proposal.kind === 'comment' &&
            t.applied.proposal.under === proposal.under))
    );
    if (traced && 'applied' in traced) return traced.applied;
    const posted = proposal && (yield* runSubjectRequest(FindWrite, issue, { proposal }, key));
    return posted && (yield* writeApplied(run, issue, key, posted));
  });

export const writeOnce = (
  run: Run,
  issue: number,
  key: string,
  write: Effect.Effect<Applied, TrackerError | StoreError, Subjects | Store>,
  proposal?: Proposal
) =>
  Effect.gen(function* () {
    const before = yield* findAppliedBefore(run, issue, key, proposal);
    if (before) return before;
    const marked = Effect.updateService(write, currentRunLinkRef, link => link && { ...link, operation: key });
    return yield* writeApplied(run, issue, key, yield* marked);
  });

const unpushed = 'The push with this reply failed, so its changes are not on the pull request yet.';

export const findAnswered = ({ replyTo = [] }: Pick<Run, 'replyTo'>, key?: string) =>
  replyTo.find(s => (key === undefined ? replyTo.length === 1 : formatEventKey(s.issue, s) === key));

export const findAnsweredKey = (run: Pick<Run, 'replyTo'>, key?: string) => {
  const a = findAnswered(run, key);
  return a && formatEventKey(a.issue, a);
};

export const writeProposals = (
  run: Run,
  proposals: Proposal[],
  to?: number,
  checkout?: { work: Checkout; tree: string },
  aside?: boolean
): Effect.Effect<Applied[], TrackerError | StoreError, Subjects | Store> =>
  Effect.gen(function* () {
    const threads = new Set(proposals.flatMap(p => (p.kind === 'comment' && p.under !== undefined ? [p.under] : [])));
    const open = (run.replyTo ?? []).filter(s => s.under === undefined || !threads.has(s.under));
    const n = readIssueNumber(run.subject);
    const places = open.length > 0 ? open : [{ issue: run.replyTo?.[0]?.issue ?? to ?? n }];
    const place = places.find(s => s.under === undefined) ?? places.at(-1)!;
    const sent = proposals
      .toSorted((a, b) => Number(b.kind === 'push') - Number(a.kind === 'push'))
      .map((p): [number, Proposal, string | undefined] => {
        if (p.kind !== 'comment') return [n, p, undefined];
        const answered = aside ? findAnswered(run, p.under) : undefined;
        if (answered) {
          const { under: _under, ...reply } = p;
          return [
            answered.issue,
            answered.under === undefined ? reply : { ...reply, under: answered.under },
            formatEventKey(answered.issue, answered),
          ];
        }
        return p.under !== undefined
          ? [run.replyTo?.find(s => s.under === p.under)?.issue ?? to ?? n, p, undefined]
          : [place.issue, { ...p, ...(place.under !== undefined && { under: place.under }) }, undefined];
      });
    const applied: Applied[] = [];
    let refused = false;
    let thrown: TrackerError | undefined;
    for (const [i, [issue, proposed]] of sent.entries()) {
      if (refused && !(proposed.kind === 'comment' && proposed.under !== undefined)) {
        applied.push({ proposal: proposed, ok: false, reason: 'push failed; not applied' });
        continue;
      }
      const p =
        refused && proposed.kind === 'comment' ? { ...proposed, body: `${proposed.body}\n\n${unpushed}` } : proposed;
      const write = writeOnce(
        run,
        issue,
        checkout
          ? getOperationKey(run, issue, proposed, `land:${i}`, p.kind === 'push' ? checkout.tree : undefined)
          : aside
            ? getReplyKey(run.id, sent[i]![2])
            : randomUUID(),
        writeSubject(issue, p, checkout?.work),
        checkout || aside ? p : undefined
      );
      const a =
        p.kind === 'push'
          ? yield* Effect.catchTag(write, 'TrackerError', e => {
              thrown = e;
              return Effect.succeed<Applied>({ proposal: p, ok: false, reason: e.message });
            })
          : yield* write;
      applied.push(a);
      if (p.kind === 'push' && !a.ok) refused = true;
    }
    if (thrown) return yield* thrown;
    return applied;
  }).pipe(useRunLink(run));
