import { Effect, Option, Schedule, Stream } from 'effect';
import type { IssueProposal, Proposal } from '../proposal.ts';
import {
  currentRunLinkRef,
  CreateSubjects,
  findSubjects,
  readSubject,
  runSubjectRequest,
  Subjects,
} from '../subjects.ts';
import { type Workflow, begin, isRunDone } from '../workflow.ts';
import {
  type Applied,
  findAnsweredKey,
  isAddable,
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
import { getOperationKey, readApplied, useRunLink, writeApplied } from './settle.ts';
import { findRouter, isDeliveredTo } from './events.ts';
import { runStatusHooks } from './live.ts';
import { isCommand, isParked, makeCallEvent, pickVerbTarget } from '../verbs.ts';
import { type Run } from '../types.ts';

export const makeRunStart = (w: Pick<Workflow, 'name'>, subject: Subject, at: string) => ({
  id: `${w.name}-${subject.id}-${at.replace(/\D/g, '')}`,
  subject,
  started: at,
});

export const createSubjects = (graph: Graph, w: Workflow, run: Run, proposals: IssueProposal[], aside?: boolean) =>
  Effect.gen(function* () {
    if (proposals.length === 0) return [];
    const n = readIssueNumber(run.subject);
    const answers = (p: IssueProposal) => findAnsweredKey(run, 'under' in p ? p.under : undefined);
    const ahead = (p: IssueProposal, i: number) => proposals.slice(0, i).filter(o => answers(o) === answers(p)).length;
    const writes = proposals.map((proposal, i) => ({
      proposal,
      operation: aside
        ? getSha(JSON.stringify([run.id, answers(proposal), 'issue', ahead(proposal, i)]))
        : getOperationKey(run, n, proposal, `file:${i}`),
    }));
    const traced = (yield* readApplied(run)).filter(a => a.ok && a.operation);
    const { applied, start, error } = yield* runSubjectRequest(CreateSubjects, n, {
      writes,
      traced,
      link: (yield* currentRunLinkRef) ?? { run: run.id, step: run.step },
    });
    const settled = yield* Effect.forEach(applied, a =>
      !a.operation || traced.some(t => t.operation === a.operation)
        ? Effect.succeed(a)
        : writeApplied(run, a.issue ?? n, a.operation, a)
    );
    if (error) return yield* error;
    const { tracker } = yield* Subjects;
    for (const k of start)
      yield* startRun(begin(w, makeRunStart(w, makeSubject(tracker, k), new Date().toISOString())), r =>
        Effect.as(runStatusHooks(graph, r), r)
      );
    return settled;
  }).pipe(useRunLink(run));

export const readFiledIssues = (source: number) =>
  Effect.map(findSubjects({ state: 'open' }), open => {
    const listed = open.filter(t => isAddable(t, 'follow-up', source) || isAddable(t, 'graph', source));
    return (
      listed.length > 0 &&
      `Open follow-up and graph issues. To add to one, propose an issue with its exact title:\n${listed.map(t => `- #${t.number} ${t.title}`).join('\n')}`
    );
  });

export const formatSettled = (run: Run) =>
  `${run.workflow} on #${run.subject.id} ${
    run.status === 'done'
      ? 'is done'
      : run.status === 'stopped'
        ? `stopped: ${run.reason}`
        : run.reason
          ? `asks: ${run.reason}`
          : 'waits for review'
  }`;

export const findUndispatchable = (
  graph: Graph,
  run: Pick<Run, 'id'>,
  proposed: Extract<Proposal, { kind: 'run' }>[],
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
  p: Extract<Proposal, { kind: 'run' }>,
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

export const queueVerbCall = (run: Run, call: VerbCall) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const trace = yield* Stream.runCollect(store.read(run.id));
    if (!trace.some(t => 'call' in t && t.call.id === call.id))
      yield* store.trace(run.id, { at: call.at, step: run.step, call });
  });
