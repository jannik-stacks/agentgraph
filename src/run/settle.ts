import {
  currentRunLinkRef,
  FindWrite,
  runSubjectRequest,
  SetHeader,
  SetStatus,
  Subjects,
  writeSubject,
} from '../subjects.ts';
import { randomUUID } from 'node:crypto';
import { Effect, Stream, Schedule } from 'effect';
import { type Workflow, isQuiet, isRunDone } from '../workflow.ts';
import { isParked } from '../verbs.ts';
import { type IssueWithPull, findIssueStatus, formatStatusHeader, getEvents, proposeQuestion } from '../context.ts';
import { Store, readLockedRun } from '../store.ts';
import { type Graph, makeRunGraph } from '../folder.ts';
import { LockHeldError } from '../owner.ts';
import type { Proposal } from '../proposal.ts';
import { getSha } from '../hash.ts';
import { type Applied, makeSubject, readIssueNumber } from '../event.ts';
import type { Services } from './execute.ts';
import { runChecksOnEndedRun } from './check.ts';
import { engineRetry, findRouter, pickNewest, readIssueWithPull, readRunSpend, runHooks } from './events.ts';
import { type Checkout, type Run, type StoreError, type TrackerError, formatReason } from '../types.ts';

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
    const w = graph.workflows[run.workflow];
    return w ? yield* writeStatus(w, run, graph) : run;
  }).pipe(Effect.scoped);

export const writeStatus = (w: Workflow, given: Run, graph: Graph) =>
  Effect.gen(function* () {
    const run = isRunDone(given) && !given.ended ? { ...given, ended: new Date().toISOString() } : given;
    const store = yield* Store;
    yield* store
      .lock(`status-${run.subject.id}`)
      .pipe(Effect.retry({ while: e => e.cause instanceof LockHeldError, schedule: Schedule.spaced('50 millis') }));
    const subjects = yield* Subjects;
    const n = readIssueNumber(run.subject);
    const before = yield* store.get(run.id);
    let shown = true;
    let next = run;
    if (!isQuiet(w)) {
      const t = yield* readIssueWithPull(w, run, graph);
      const pulled = (t.pull ?? t.issue.pull) !== undefined;
      const others = (yield* store.list({ subject: run.subject })).filter(r => {
        const of = graph.workflows[r.workflow];
        return r.id !== run.id && of !== undefined && !isQuiet(of);
      });
      const router = findRouter(graph)?.name;
      const runs = [...others, run];
      const from = findIssueStatus(run.statusUnsynced || !before ? others : [...others, before], pulled, router);
      const to = findIssueStatus(runs, pulled, router)!;
      if (to !== from && graph.status !== false && subjects.handles(SetStatus))
        shown = yield* subjects.send(SetStatus, { to, ...(graph.status && { names: graph.status }) }, run.subject).pipe(
          Effect.as(true),
          Effect.catchTag('TrackerError', e => Effect.as(Effect.logWarning(`status of issue ${n}`, e), false))
        );
      if (to !== from && shown)
        next = yield* runHooks(graph, next, 'status', {
          repo: graph.repo,
          to,
          ...(from && { from }),
        });
      const thread = (t.pull ?? t.issue).number;
      yield* Effect.forEach(
        proposeQuestion(before, run, t, runs, subjects.tracker.studio, graph.registry.syntaxes[0], w.on.issues?.label),
        p => writeOnce(run, thread, formatQuestionKey(run, t), writeSubject(thread, p), p)
      );
      if (subjects.handles(SetHeader)) {
        const spent = new Map(
          yield* Effect.forEach(runs, r => Effect.map(readRunSpend(r.id), spend => [r.id, spend] as const))
        );
        const pull = t.pull ?? (t.issue.pull ? t.issue : undefined);
        const header = formatStatusHeader(
          runs,
          pulled,
          r => graph.workflows[r.workflow]?.steps.map(s => s.name) ?? [],
          r => spent.get(r.id)!,
          { ...(pull && { pull: pull.url }), ...(subjects.tracker.studio && { studio: subjects.tracker.studio }) },
          router
        );
        const on = pull?.number ?? n;
        const last = pickNewest(...runs.filter(isRunDone).map(r => r.ended));
        const kept = runs
          .filter(r => !isRunDone(r) || r.pendingChecks || r.ended === last)
          .map(r => (r.waiting && 'why' in r.waiting ? { ...r, waiting: { ...r.waiting, why: '' } } : r));
        const to = (k: number) => ({ header: k === on ? header : '', ...(k === n && { runs: kept }) });
        yield* Effect.forEach(on === n ? [on] : [on, n], k =>
          subjects
            .send(SetHeader, to(k), makeSubject(run.subject, k))
            .pipe(Effect.catchTag('TrackerError', e => Effect.logWarning(`status header of #${k}`, e)))
        );
      }
    }
    const ended = isRunDone(run) && !(before && isRunDone(before));
    if (shown === !next.statusUnsynced && next === run && !ended) return run;
    const { statusUnsynced: _statusUnsynced, ...rest } = next;
    const saved = { ...rest, ...(!shown && { statusUnsynced: true as const }) };
    yield* store.put(saved);
    return saved;
  }).pipe(
    Effect.scoped,
    useRunLink(given),
    Effect.catchTag('TrackerError', e => Effect.as(Effect.logWarning(`status of run ${given.id}`, e), given))
  );

export const writeMovedStatus = (w: Workflow, current: Run, moved: Run, graph: Graph) => {
  const { waiting: _waiting, retried: _retried, ...rest } = moved;
  return writeStatus(w, isParked(current) && isParked(moved) ? rest : moved, graph);
};

export const writeAppliedTrace = (id: string, step: string, applied: Applied[]) =>
  Effect.flatMap(Store, store =>
    store.trace(id, ...applied.filter(a => !a.operation).map(a => ({ at: new Date().toISOString(), step, applied: a })))
  );

const formatQuestionKey = (run: Run, t: IssueWithPull) =>
  getSha(
    JSON.stringify([
      run.id,
      run.step,
      'question',
      formatReason(run),
      run.answers?.filter(a => a.answer !== engineRetry).length ?? 0,
      getEvents(t)
        .filter(m => m.trusted && !m.bot)
        .toSorted((a, b) => a.at.localeCompare(b.at))
        .at(-1)?.id,
    ])
  );

export const formatSlotKey = <P>(
  run: Run,
  slot: string,
  kind: string,
  ps: readonly P[],
  i: number,
  by: (p: P) => unknown
) => getSha(JSON.stringify([run.id, slot, kind, by(ps[i]!), ps.slice(0, i).filter(p => by(p) === by(ps[i]!)).length]));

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

export const findAnswered = (run: Pick<Run, 'replyTo'>, id?: string) =>
  id === undefined ? (run.replyTo?.length === 1 ? run.replyTo[0] : undefined) : run.replyTo?.find(s => s.id === id);

export const writeProposals = (
  run: Run,
  proposals: Proposal[],
  to?: number,
  checkout?: { work: Checkout; tree: string },
  slot?: string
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
        const answered = slot === undefined ? undefined : findAnswered(run, p.under);
        if (answered) {
          const { under: _under, ...reply } = p;
          return [
            answered.issue,
            answered.under === undefined ? reply : { ...reply, under: answered.under },
            answered.id,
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
          : slot
            ? formatSlotKey(run, slot, p.kind, sent, i, ([, , answered]) => answered)
            : randomUUID(),
        writeSubject(issue, p, checkout?.work),
        checkout || slot ? p : undefined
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
