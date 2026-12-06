import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Effect, Option, Schedule, Stream, Struct } from 'effect';
import type { Control } from '../proposal.ts';
import { findSubjects, readSubject, runSubjectRequest, Subjects, TrackerError } from '../subjects.ts';
import { type Workflow, begin, isRunDone, readBranchTemplates } from '../workflow.ts';
import { type Applied, type VerbCall, isRunOn, makeSubject, readIssueNumber, type Subject } from '../event.ts';
import { startRun, Store } from '../store.ts';
import { LockHeldError } from '../owner.ts';
import type { Graph } from '../folder.ts';
import { getSha } from '../hash.ts';
import { findRouter, pickTriggerSettings, writeReceivedEvents } from './events.ts';
import { runStatusHooks } from './live.ts';
import { isCommand, pickVerbTarget } from '../verbs.ts';
import { PlaceCall } from '../plugins/place/requests.ts';
import { formatCause, writeFileUnder } from '../read.ts';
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
    const held =
      !isHuman &&
      (yield* Effect.flatMap(Store, s => s.list())).some(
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

const initializeRun = (graph: Graph, r: Run) =>
  Effect.gen(function* () {
    const { files = {}, inputs, call } = r.pendingStart ?? {};
    const dir = join((yield* Store).getRunDir(r.id), 'files');
    yield* Effect.forEach(Object.entries(files), ([path, body]) =>
      Effect.tryPromise({
        try: () => writeFileUnder(dir, path, body),
        catch: e => new TrackerError({ message: `start file ${path}: ${formatCause(e)}` }),
      })
    );
    if (inputs) yield* writeReceivedEvents(r, [], r.started);
    const ready = Struct.omit(r, ['pendingStart']);
    yield* runStatusHooks(graph, ready);
    if (call) yield* queueVerbCall(r, { ...call, at: r.started, ...(call.verb === 'answer' && { run: r.id }) });
    return ready;
  });

export const finishRunStart = (graph: Graph, run: Run) => startRun(run, r => initializeRun(graph, r), true);

export const startWorkflowRun = (
  graph: Graph,
  p: Omit<Extract<typeof Control.Type, { kind: 'run' }>, 'kind'>,
  seed: Partial<Run> = {},
  setup: NonNullable<Run['pendingStart']> = {}
) =>
  Effect.gen(function* () {
    const w = graph.workflows[p.workflow]!;
    const subject = makeSubject((yield* Subjects).tracker, p.issue);
    const store = yield* Store;
    yield* store.lock(String(p.issue), 'issues').pipe(
      Effect.retry({ while: e => e.cause instanceof LockHeldError, schedule: Schedule.spaced('20 millis'), times: 50 }),
      Effect.mapError(e => new TrackerError({ message: `#${p.issue} is busy: ${formatCause(e.cause)}`, busy: true }))
    );
    const runs = (yield* store.list()).filter(r => isRunOn(r, p.issue) && r.workflow === p.workflow);
    const known = seed.startKey === undefined ? undefined : runs.find(r => r.startKey === seed.startKey);
    const asked = ({ files, call }: typeof setup) => ({ files, input: call?.input });
    if (known?.pendingStart && !isDeepStrictEqual(asked(known.pendingStart), asked(setup)))
      return yield* new TrackerError({ message: `start ${seed.startKey} was asked before with other files or text` });
    if (known) return known.pendingStart ? yield* finishRunStart(graph, known) : known;
    if (runs.some(r => !isRunDone(r) && r.id !== seed.parent)) return undefined;
    for (let tries = 0; tries < (seed.started ? 1 : 3); tries++) {
      const at = seed.started ?? new Date().toISOString();
      const begun = begin(
        w,
        { ...makeRunStart(w, subject, at), ...seed },
        w.steps.find(s => s.name === p.step)
      );
      const pending: Run = { ...begun, ...seed, pendingStart: setup };
      const run = yield* startRun(pending, r => initializeRun(graph, r));
      if (run) return run;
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

export const pickCallRun = (graph: Graph, call: VerbCall, stored?: Run) =>
  Effect.gen(function* () {
    const runs = (yield* Effect.flatMap(Store, s => s.list())).filter(r => r.id !== call.source.actor);
    const named = call.run === undefined ? undefined : runs.find(r => r.id === call.run);
    const issue = call.issue ?? (named && readIssueNumber(named.subject));
    if (issue === undefined) return { why: `no run ${call.run}` };
    if (!call.source.trusted) return { why: `${call.source.actor} may not ${call.verb}` };
    const target = pickVerbTarget(graph, runs, { ...call, issue }, findRouter(graph)?.name, named ?? stored);
    if ('why' in target) return { why: target.why };
    const run = isCommand(call) ? target.run : (named ?? runs.find(r => r.id === stored?.id));
    return run && !isRunDone(run) ? { issue, run } : { issue };
  });

export const readOwner = (graph: Graph, call: VerbCall, list = findSubjects({ state: 'open' })) =>
  Effect.gen(function* () {
    const place = call.on ?? call.issue;
    if (call.verb === 'start') return { call, placed: undefined };
    const runs = yield* Effect.flatMap(Store, s => s.list());
    const named = runs.find(r => r.id === call.run);
    const issue = named && readIssueNumber(named.subject);
    if (issue !== undefined && call.on !== undefined && (call.issue ?? issue) !== issue)
      return yield* new TrackerError({ message: `${call.verb} on #${place} belongs to #${issue}` });
    if (issue !== undefined)
      return {
        call: { ...call, issue, ...(place !== issue && place !== undefined && { on: place }) },
        placed: undefined,
      };
    if (place === undefined) return { call, placed: undefined };
    const router = findRouter(graph);
    const read = { runs, on: pickTriggerSettings(graph), branches: readBranchTemplates(graph.workflows) };
    const sent = { call, ...read, listing: yield* list, ...(router && { router: router.name }) };
    const { run, ...owned } = yield* runSubjectRequest(PlaceCall, place, sent);
    return { call: { ...call, ...owned }, placed: runs.find(r => r.id === run) };
  });

export const queueVerbCall = (run: Run, call: VerbCall) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const trace = yield* Stream.runCollect(store.read(run.id));
    if (!trace.some(t => 'call' in t && t.call.id === call.id))
      yield* store.trace(run.id, { at: call.at, step: run.step, call });
  });
