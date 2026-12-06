import { Effect, Option, Schedule, Stream } from 'effect';
import type { Control } from '../proposal.ts';
import { findSubjects, readSubject, Subjects, TrackerError } from '../subjects.ts';
import { type Workflow, begin, isRunDone } from '../workflow.ts';
import {
  type Applied,
  type Instruction,
  type VerbCall,
  isRunOn,
  makeSubject,
  readIssueNumber,
  type Subject,
} from '../event.ts';
import { startRun, Store } from '../store.ts';
import { LockHeldError } from '../owner.ts';
import type { Graph } from '../folder.ts';
import { getSha } from '../hash.ts';
import { findRouter, isDeliveredTo } from './events.ts';
import { runStatusHooks } from './live.ts';
import { findRunPull } from './pull/branch.ts';
import { isCommand, isParked, makeCallEvent, pickVerbTarget } from '../verbs.ts';
import { type Run } from '../types.ts';

export const makeRunStart = (w: Pick<Workflow, 'name'>, subject: Subject, at: string) => ({
  id: `${w.name}-${subject.id}-${at.replace(/\D/g, '')}`,
  subject,
  started: at,
});

export const startParts = (graph: Graph, w: Workflow, start: readonly { issue: number; operation: string }[]) =>
  Effect.flatMap(Subjects, ({ tracker }) =>
    Effect.forEach(start, ({ issue, operation }) => {
      const begun = makeRunStart(w, makeSubject(tracker, issue), new Date().toISOString());
      return startRun(begin(w, { ...begun, id: `${w.name}-${issue}-${getSha(operation, 12)}` }), r =>
        Effect.as(runStatusHooks(graph, r), r)
      );
    })
  );

export const findUndispatchable = (
  graph: Graph,
  run: Pick<Run, 'id'>,
  proposed: Extract<typeof Control.Type, { kind: 'run' }>[],
  isHuman = false
) =>
  Effect.gen(function* () {
    const [p] = proposed;
    if (!p) return [];
    const w = graph.workflows[p.workflow];
    const issue = Option.getOrUndefined(yield* Effect.option(readSubject(p.issue)));
    const held = (yield* Effect.flatMap(Store, s => s.list())).some(
      r => isRunOn(r, p.issue) && r.workflow === p.workflow && !isRunDone(r) && r.id !== run.id
    );
    const reason =
      proposed.length > 1
        ? 'propose one run at a time'
        : !w
          ? `the graph has no workflow ${p.workflow}`
          : p.step !== undefined && !w.steps.some(s => s.name === p.step)
            ? `${p.workflow} has no step ${p.step}`
            : !isHuman && !w.on.dispatch
              ? `${p.workflow} is not a workflow with on: dispatch`
              : !issue || (issue.pull && !isHuman)
                ? `#${p.issue} is not an issue`
                : held
                  ? `a live run holds #${p.issue}`
                  : undefined;
    return reason === undefined ? [] : proposed.map((proposal): Applied => ({ proposal, ok: false, reason }));
  });

export const startProposedRun = (
  graph: Graph,
  run: Pick<Run, 'id'>,
  p: Extract<typeof Control.Type, { kind: 'run' }>,
  seed?: Pick<Run, 'onto' | 'feedback' | 'replyTo' | 'meta' | 'checkout' | 'reported' | 'answers'>,
  at?: string
) =>
  Effect.gen(function* () {
    const w = graph.workflows[p.workflow]!;
    const subject = makeSubject((yield* Subjects).tracker, p.issue);
    const store = yield* Store;
    yield* store
      .lock(`issue-${p.issue}`)
      .pipe(Effect.retry({ while: e => e.cause instanceof LockHeldError, schedule: Schedule.spaced('20 millis') }));
    if (
      (yield* store.list()).some(
        r => isRunOn(r, p.issue) && r.workflow === p.workflow && !isRunDone(r) && r.id !== run.id
      )
    )
      return undefined;
    for (let tries = 0; tries < (at ? 1 : 3); tries++) {
      const child: Run = {
        ...begin(
          w,
          { ...makeRunStart(w, subject, at ?? new Date().toISOString()), ...seed },
          w.steps.find(s => s.name === p.step)
        ),
        parent: run.id,
        ...seed,
      };
      const started = yield* startRun(child, r => Effect.as(runStatusHooks(graph, r), r));
      if (started) return started;
      yield* Effect.sleep('1 millis');
    }
    return undefined;
  }).pipe(Effect.scoped);

export const findResumedStart = (runs: readonly Run[], w: Workflow, issue: number, restart?: string) => {
  const last = runs
    .filter(r => isRunOn(r, issue) && r.workflow === w.name)
    .toSorted((a, b) => a.started.localeCompare(b.started))
    .at(-1);
  const from = restart ?? (last?.status === 'stopped' && last.retried ? last.step : undefined);
  const kept = from !== undefined && last;
  return {
    step: from,
    ...(kept && kept.reported && { reported: kept.reported }),
    ...(kept && kept.answers && { answers: kept.answers }),
  };
};

const findRecipient = (graph: Graph, runs: readonly Run[], issue: number, call: VerbCall) =>
  runs.find(
    r =>
      isRunOn(r, issue) &&
      !isRunDone(r) &&
      (call.source.origin === 'run' || isParked(r) || isDeliveredTo(graph, r.workflow, { kind: 'comment' }))
  );

export const pickCallRun = (graph: Graph, call: VerbCall, stored?: Run) =>
  Effect.gen(function* () {
    const runs = (yield* Effect.flatMap(Store, s => s.list())).filter(r => r.id !== call.source.actor);
    const named = call.run === undefined ? undefined : runs.find(r => r.id === call.run);
    const issue = call.issue ?? (named && readIssueNumber(named.subject));
    if (issue === undefined) return { why: `no run ${call.run}` };
    if (!call.source.trusted) return { why: `${call.source.actor} may not ${call.verb}` };
    const event = makeCallEvent(call, issue);
    const target = pickVerbTarget(graph, runs, event, findRouter(graph)?.name, named ?? stored);
    if (target && 'why' in target) return { why: target.why };
    const run = isCommand(event) ? target?.run : (named ?? stored ?? findRecipient(graph, runs, issue, call));
    return run && !isRunDone(run) ? { issue, run } : { issue };
  });

export const readOwner = <C extends Instruction>(graph: Graph, call: C, list = findSubjects({ state: 'open' })) =>
  Effect.gen(function* () {
    if (!('verb' in call) || call.verb === 'start') return call;
    const place = call.on ?? call.issue;
    const runs = yield* Effect.flatMap(Store, s => s.list());
    const named = runs.find(r => r.id === call.run);
    if (!named && place === undefined) return call;
    const open = named ? [] : yield* list;
    const owner =
      named ??
      runs.find(r => !isRunOn(r, place) && findRunPull(graph.workflows[r.workflow], r, open)?.number === place);
    const owned = owner ? readIssueNumber(owner.subject) : place!;
    if (call.on !== undefined && (call.issue ?? owned) !== owned)
      return yield* new TrackerError({ message: `${call.verb} on #${place} belongs to #${owned}` });
    return place === undefined || place === owned ? { ...call, issue: owned } : { ...call, issue: owned, on: place };
  });

export const queueVerbCall = (run: Run, call: VerbCall) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const trace = yield* Stream.runCollect(store.read(run.id));
    if (!trace.some(t => 'call' in t && t.call.id === call.id))
      yield* store.trace(run.id, { at: call.at, step: run.step, call });
  });
