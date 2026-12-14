import { OpenWorkspace } from '../requests.ts';
import { OpenCheckout } from '../plugins/git/checkout/requests.ts';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Effect, Option, Schedule, Schema, Struct } from 'effect';
import type { Control } from '../proposal.ts';
import { findSubjects, readSubject, runSubjectRequest, Subjects, TrackerError } from '../subjects.ts';
import { type Workflow, begin, isRunDone, readBranchTemplates } from '../workflow.ts';
import { type Applied, VerbCall, isSameSubject, makeSubject, readIssueNumber, type Subject } from '../event.ts';
import { isLockHeld, startRun, Store, StoreError, writeFileAtomic } from '../store.ts';
import type { Graph } from '../folder.ts';
import { getSha } from '../hash.ts';
import { findRouter, queueVerbCall, writeReceivedEvents } from './events.ts';
import { runStatusHooks } from './live.ts';
import { isCommand, pickVerbTarget } from '../verbs.ts';
import { PlaceCall } from '../plugins/place/requests.ts';
import { formatCause, parseJson, readRecordSync, writeFileUnder } from '../read.ts';
import { Flag } from '../exec.ts';
import { type Run, type RunRecord } from '../record.ts';
import { readRunGraph } from './definition.ts';

export const makeRunStart = (w: Pick<Workflow, 'name'>, subject: Subject, at: string) => ({
  id: `${w.name}-${subject.id}-${at.replace(/\D/g, '')}`,
  subject,
  started: at,
});

export const startParts = (graph: Graph, w: Workflow, start: readonly { issue: number; operation: string }[]) =>
  Effect.flatMap(Subjects, ({ tracker }) =>
    Effect.forEach(start, ({ issue, operation }) => {
      const begun = makeRunStart(w, makeSubject(tracker, issue), new Date().toISOString());
      if (!graph.definition)
        return Effect.fail(
          new StoreError({ path: graph.dir, cause: new Error('loaded workflow definition is missing') })
        );
      return startRun(
        { ...begin(w, { ...begun, id: `${w.name}-${issue}-${getSha(operation, 12)}` }), definition: graph.definition },
        r => Effect.as(runStatusHooks(graph, r), r)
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
    const subject = makeSubject((yield* Subjects).tracker, p.issue);
    const issue = Option.getOrUndefined(yield* Effect.option(readSubject(p.issue)));
    const held =
      !isHuman &&
      (yield* Effect.flatMap(Store, s => s.list())).some(
        r => isSameSubject(r, { subject }) && r.workflow === p.workflow && !isRunDone(r) && r.id !== run.id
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

const StartSetup = Schema.Struct({
  call: Schema.optionalKey(VerbCall),
  input: Schema.optionalKey(VerbCall.fields.input),
  inputs: Flag,
  files: VerbCall.fields.files,
});

const ordered = (value: Record<string, string>) =>
  Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const getStartHash = (setup: typeof StartSetup.Type) =>
  getSha(JSON.stringify([ordered(setup.files ?? {}), ordered(setup.input ?? setup.call?.input ?? {})]));

const useStartSetup = <A>(dir: string, use: (path: string) => A) =>
  Effect.try({ try: () => use(join(dir, 'start.json')), catch: e => new TrackerError({ message: formatCause(e) }) });

const readStartSetup = (dir: string) => useStartSetup(dir, path => parseJson(StartSetup, readRecordSync(path), path));

export const readRunInput = (run: Pick<RunRecord, 'id' | 'startHash'>) =>
  Effect.gen(function* () {
    if (!run.startHash) return yield* new TrackerError({ message: `run ${run.id} has no verified saved start input` });
    const setup = yield* Effect.flatMap(Store, store => readStartSetup(store.getRunDir(run.id))).pipe(
      Effect.mapError(() => new TrackerError({ message: `run ${run.id} has no readable saved start input` }))
    );
    if (getStartHash(setup) !== run.startHash)
      return yield* new TrackerError({ message: `run ${run.id} saved start input does not match its accepted hash` });
    return { input: setup.input ?? setup.call?.input ?? {}, files: setup.files ?? {} };
  });

const initializeRun = <R extends RunRecord>(graph: Graph, r: R, setup: typeof StartSetup.Type) =>
  Effect.gen(function* () {
    const runDir = (yield* Store).getRunDir(r.id);
    const { files = {}, inputs, call } = setup;
    yield* Effect.forEach(Object.entries(files), ([path, body]) =>
      Effect.tryPromise({
        try: () => writeFileUnder(join(runDir, 'files'), path, body),
        catch: e => new TrackerError({ message: `start file ${path}: ${formatCause(e)}` }),
      })
    );
    if (inputs) yield* writeReceivedEvents(r, [], r.started);
    const ready = { ...r };
    delete ready.pendingStart;
    if (!ready.startHash) ready.startHash = getStartHash(setup);
    yield* runStatusHooks(graph, ready);
    if (call)
      yield* queueVerbCall(r, {
        ...call,
        input: setup.input ?? call.input,
        at: r.started,
        ...(call.verb === 'answer' && { run: r.id }),
      });
    return ready;
  });

export const startPendingRun = <R extends RunRecord>(
  graph: Graph,
  run: R,
  resume = true,
  setup?: typeof StartSetup.Type
) =>
  startRun(
    run,
    r =>
      Effect.gen(function* () {
        const setup = yield* Effect.flatMap(Store, store => readStartSetup(store.getRunDir(r.id)));
        if (r.startHash && getStartHash(setup) !== r.startHash)
          return yield* new TrackerError({ message: `run ${r.id} saved start input does not match its accepted hash` });
        const saved = yield* readRunGraph(graph, r);
        return yield* initializeRun(saved, r, setup);
      }),
    resume,
    setup === undefined
      ? Effect.void
      : Effect.flatMap(Store, store =>
          useStartSetup(store.getRunDir(run.id), path => writeFileAtomic(path, setup, { mode: 0o600 }))
        )
  );

export const startRecordRun = (
  graph: Graph,
  p: Pick<Extract<typeof Control.Type, { kind: 'run' }>, 'workflow' | 'step'>,
  seed: Partial<RunRecord> = {},
  setup: typeof StartSetup.Type = {}
) =>
  Effect.gen(function* () {
    if (!graph.definition)
      return yield* new StoreError({ path: graph.dir, cause: new Error('loaded workflow definition is missing') });
    const w = graph.workflows[p.workflow]!;
    const step = w.steps.find(s => s.name === p.step);
    const subject = seed.subject;
    const opener =
      seed.opener ??
      (!subject || !graph.registry.implicitWorkspace || !graph.registry.handlers.has(OpenCheckout._tag)
        ? graph.registry.handlers.get(OpenWorkspace._tag)?.plugin
        : undefined);
    const store = yield* Store;
    yield* store
      .lock(getSha(JSON.stringify(subject ?? [p.workflow, seed.startKey ?? 'fresh'])), subject ? 'issues' : 'starts')
      .pipe(
        Effect.retry({
          while: isLockHeld,
          schedule: Schedule.spaced('20 millis'),
          times: 50,
        }),
        Effect.mapError(
          e =>
            new TrackerError({
              message: `${subject ? `#${subject.id}` : `start ${seed.startKey ?? p.workflow}`} is busy: ${formatCause(e.cause)}`,
              busy: true,
            })
        )
      );
    const runs = (yield* store.listRecords()).filter(
      r =>
        (subject ? r.subject && isSameSubject({ subject: r.subject }, { subject }) : !r.subject) &&
        r.workflow === p.workflow
    );
    const known = seed.startKey === undefined ? undefined : runs.find(r => r.startKey === seed.startKey);
    const wanted = ({ files, call }: typeof setup) => ({ files, input: call?.input });
    const before = known?.pendingStart && (yield* readStartSetup(store.getRunDir(known.id)));
    if (
      (known?.startHash && known.startHash !== getStartHash(setup)) ||
      (before && !known?.startHash && !isDeepStrictEqual(wanted(before), wanted(setup)))
    )
      return yield* new TrackerError({ message: `start ${seed.startKey} was asked before with other files or text` });
    if (known && !known.pendingStart && !known.startHash)
      return yield* new TrackerError({
        message: `start ${seed.startKey} has no saved input identity; cannot verify retry`,
      });
    if (known) return known.pendingStart ? yield* startPendingRun(graph, known) : known;
    if (subject && runs.some(r => r.checkRequest || (!isRunDone(r) && r.id !== seed.parent))) return undefined;
    for (let tries = 0; tries < (seed.started ? 1 : 3); tries++) {
      const at = seed.started ?? new Date().toISOString();
      const start = subject
        ? makeRunStart(w, subject, at)
        : { id: `${w.name}-${getSha(seed.startKey ?? at, 12)}`, started: at };
      const begun = begin(
        w,
        { ...start, ...seed, id: seed.id ?? (subject ? `${start.id}-${getSha(subject.plugin, 12)}` : start.id) },
        step
      );
      const run = yield* startPendingRun(
        graph,
        {
          ...begun,
          ...seed,
          ...(opener && { opener }),
          startHash: getStartHash(setup),
          definition: graph.definition,
          pendingStart: true,
        },
        false,
        setup
      );
      if (run) return run;
      yield* Effect.sleep('1 millis');
    }
    return undefined;
  }).pipe(Effect.scoped);

export const startWorkflowRun = (
  graph: Graph,
  p: Omit<Extract<typeof Control.Type, { kind: 'run' }>, 'kind'>,
  seed: Partial<Run> = {},
  setup: Parameters<typeof startRecordRun>[3] = {}
) =>
  Effect.gen(function* () {
    const subject = makeSubject((yield* Subjects).tracker, p.issue);
    if (seed.subject && !isSameSubject({ subject }, { subject: seed.subject }))
      return yield* new TrackerError({ message: 'cannot start a run for a different subject owner' });
    const run = yield* startRecordRun(graph, p, { ...seed, subject }, setup);
    return run && { ...run, subject };
  });

export const findResumedStart = (runs: readonly Run[], w: Workflow, subject: Subject, restart?: string) => {
  const last = runs
    .filter(r => isSameSubject(r, { subject }) && r.workflow === w.name)
    .toSorted((a, b) => a.started.localeCompare(b.started))
    .at(-1);
  const from = restart ?? (last?.status === 'stopped' && last.retried ? last.step : undefined);
  return { step: from, ...(from !== undefined && last && Struct.pick(last, ['reported', 'answers'])) };
};

export const pickCallRun = (graph: Graph, call: VerbCall, stored?: Run) =>
  Effect.gen(function* () {
    const { tracker } = yield* Subjects;
    const runs = (yield* Effect.flatMap(Store, s => s.list())).filter(
      r => r.id !== call.source.actor && r.subject.plugin === tracker.plugin
    );
    const named = call.run === undefined ? undefined : runs.find(r => r.id === call.run);
    const issue = call.issue ?? (named && readIssueNumber(named.subject));
    if (issue === undefined) return { why: `no run ${call.run}` };
    if (!call.source.trusted) return { why: `${call.source.actor} may not ${call.verb}` };
    const localStored = stored?.subject.plugin === tracker.plugin ? stored : undefined;
    const subject = makeSubject(tracker, issue);
    const on = runs.filter(r => isSameSubject(r, { subject }));
    const target = pickVerbTarget(graph, on, { ...call, issue }, findRouter(graph)?.name, named ?? localStored);
    if ('why' in target) return { why: target.why };
    const run = isCommand(call) ? target.run : (named ?? runs.find(r => r.id === localStored?.id));
    if (run?.pendingStart) return { why: `run ${run.id} is busy`, busy: true as const };
    return run && !isRunDone(run) ? { issue, run } : { issue };
  });

export const readOwner = (graph: Graph, call: VerbCall, list = findSubjects({ state: 'open' })) =>
  Effect.gen(function* () {
    const place = call.on ?? call.issue;
    if (call.verb === 'start') return { call, placed: undefined };
    const owner = (yield* Subjects).tracker.plugin;
    const all = yield* Effect.flatMap(Store, s => s.list());
    if (call.run && all.some(r => r.id === call.run && r.subject.plugin !== owner))
      return yield* new TrackerError({ message: `run ${call.run} belongs to another subject owner` });
    const runs = all.filter(r => r.subject.plugin === owner);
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
    const read = {
      runs,
      on: Object.fromEntries(Object.values(graph.workflows).map(w => [w.name, w.on])),
      branches: readBranchTemplates(graph.workflows),
    };
    const sent = { call, ...read, listing: yield* list, ...(router && { router: router.name }) };
    const { run, ...owned } = yield* runSubjectRequest(PlaceCall, place, sent);
    return { call: { ...call, ...owned }, placed: runs.find(r => r.id === run) };
  });
