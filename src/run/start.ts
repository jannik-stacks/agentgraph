import { Effect, Stream } from 'effect';
import type { IssueProposal, Proposal } from '../proposal.ts';
import { currentRunLinkRef, findSubjects, runSubjectRequest, Subjects, WriteIssues } from '../subjects.ts';
import { type Workflow, begin, isRunDone } from '../workflow.ts';
import { type Applied, type VerbCall, isRunOn, makeSubject, readIssueNumber, type Subject } from '../event.ts';
import { Store } from '../store.ts';
import { LockHeldError } from '../owner.ts';
import type { Graph } from '../folder.ts';
import { getOperationKey, useRunLink } from './settle.ts';
import { findRouter, isDeliveredTo, isInScope, isRetro } from './events.ts';
import { isCommand, isParked, makeCallEvent, pickVerbTarget } from '../verbs.ts';
import { type Run, type RunRecord } from '../types.ts';

export const makeRunStart = (w: Pick<Workflow, 'name'>, subject: Subject, at: string) => ({
  id: `${w.name}-${subject.id}-${at.replace(/\D/g, '')}`,
  subject,
  started: at,
});

export const startRun = <A extends RunRecord, E = never, R = never>(
  run: A,
  ready: (run: A) => Effect.Effect<A, E, R> = Effect.succeed
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const locked = yield* store.lock(run.id).pipe(
      Effect.as(true),
      Effect.catchIf(
        e => e.cause instanceof LockHeldError,
        () => Effect.succeed(false)
      )
    );
    if (!locked) return;
    if (yield* store.getRecord(run.id)) return;
    yield* store.put(run);
    const first = yield* ready(run);
    if (first !== run) yield* store.put(first);
    return first;
  }).pipe(Effect.scoped);

export const createIssues = (w: Workflow, run: Run, proposals: IssueProposal[]) =>
  Effect.gen(function* () {
    if (proposals.length === 0) return [];
    const n = readIssueNumber(run.subject);
    const link = yield* currentRunLinkRef;
    const key = getOperationKey(run, n, proposals[0]!, 'file');
    const { applied, start } = yield* runSubjectRequest(WriteIssues, n, { proposals, ...(link && { link }) }, key);
    for (const k of start)
      yield* startRun(begin(w, makeRunStart(w, makeSubject(run.subject, k), new Date().toISOString())));
    return applied;
  }).pipe(useRunLink(run));

export const readFiledIssues = () =>
  Effect.map(findSubjects({ state: 'open' }), open => {
    const listed = open.filter(t => t.labels.some(l => l === 'follow-up' || l === 'graph'));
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
    const issue = (yield* findSubjects({ state: 'open' })).find(t => t.number === p.issue);
    const held = (yield* Effect.flatMap(Store, s => s.list())).some(
      r => isRunOn(r, p.issue) && !isRunDone(r) && r.id !== run.id
    );
    const reason =
      proposed.length > 1
        ? 'propose one run at a time'
        : !w
          ? `the graph has no workflow ${p.workflow}`
          : !isHuman && !w.on.dispatch
            ? `${p.workflow} is not a workflow with on: dispatch`
            : !issue || issue.pull
              ? `#${p.issue} is not an open issue`
              : !isInScope(graph, issue)
                ? `#${p.issue} is outside the graph milestone`
                : held
                  ? `a live run holds #${p.issue}`
                  : undefined;
    return reason === undefined ? [] : proposed.map((proposal): Applied => ({ proposal, ok: false, reason }));
  });

export const startProposedRun = (
  graph: Graph,
  run: Pick<Run, 'id'>,
  p: Extract<Proposal, { kind: 'run' }>,
  seed?: Pick<Run, 'onto' | 'feedback' | 'replyTo' | 'meta' | 'checkout'>
) =>
  Effect.gen(function* () {
    const w = graph.workflows[p.workflow]!;
    const subject = makeSubject((yield* Subjects).tracker, p.issue);
    for (let tries = 0; tries < 3; tries++) {
      const child: Run = {
        ...begin(
          w,
          makeRunStart(w, subject, new Date().toISOString()),
          w.steps.find(s => s.name === p.step)
        ),
        parent: run.id,
        ...seed,
      };
      const started = yield* startRun(child);
      if (started) return started;
      yield* Effect.sleep('1 millis');
    }
    return undefined;
  });

const findRecipient = (graph: Graph, runs: readonly Run[], issue: number, call: VerbCall) => {
  const open = runs.filter(
    r =>
      isRunOn(r, issue) &&
      !isRunDone(r) &&
      (call.source.origin === 'run' || isParked(r) || isDeliveredTo(graph, r.workflow, { kind: 'comment' }))
  );
  return open.find(r => !isRetro(graph, r)) ?? open[0];
};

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

export const queueVerbCall = (run: Run, call: VerbCall, meta?: Run['meta']) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const trace = yield* Stream.runCollect(store.read(run.id));
    if (!trace.some(t => 'call' in t && t.call.id === call.id))
      yield* store.trace(run.id, { at: call.at, step: run.step, call, ...(meta && { meta }) });
  });
