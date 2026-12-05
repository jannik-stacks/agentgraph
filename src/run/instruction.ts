import { join } from 'node:path';
import { Effect, type Semaphore } from 'effect';
import { findSubjects, readSubject } from '../subjects.ts';
import { type Graph } from '../folder.ts';
import { type VerbCall, isRunOn, readIssueNumber } from '../event.ts';
import { readLockedRun, Store } from '../store.ts';
import { makeOutcomeLine } from '../trace.ts';
import { transition, isHumanWaitStep, isRunDone, type Workflow } from '../workflow.ts';
import { archiveVerbs, findCommandRefusal, isVerb, verbTable } from '../verbs.ts';
import { type Services } from './execute.ts';
import { runLaterChecks } from './check.ts';
import { writeMovedStatus, writeStatus } from './settle.ts';
import {
  findResumedStart,
  restoreRuns,
  findUndispatchable,
  pickCallRun,
  queueVerbCall,
  startProposedRun,
} from './start.ts';
import { findRouter, runCallWaiters, writeReceivedEvents } from './events.ts';
import { formatCause, isOnSubject, type Run, type RunRecord, type StoreError, TrackerError } from '../types.ts';
import { isPlainPath, maxPluginFileBytes, writeFileUnder } from '../read.ts';

import { findRunPull } from './pull/branch.ts';
import { type DriveFork, parseRunMeta, syncIssue } from './sync.ts';
import { getGate } from './scan.ts';

export type Instruction = { kind: 'check'; checks: readonly string[]; workflow?: string; issue?: number } | VerbCall;

const resumeRun = (graph: Graph, id: string) =>
  Effect.gen(function* () {
    const store = yield* Store;
    yield* store.lock(id);
    const run = yield* store.get(id);
    const outcome = run && verbTable.resume.apply(run);
    if (!run) return yield* new TrackerError({ message: `no run ${id}` });
    if (!outcome) return yield* new TrackerError({ message: `run ${id} is not parked by an engine error` });
    const workflow = graph.workflows[run.workflow];
    if (!workflow?.steps.some(s => s.name === run.step))
      return yield* new TrackerError({ message: `the graph has no step ${run.workflow}/${run.step}` });
    const next = yield* writeMovedStatus(workflow, run, transition(workflow, run, outcome), graph);
    yield* store.trace(run.id, makeOutcomeLine(run.step, outcome, next));
    yield* store.put(next);
    return next;
  }).pipe(Effect.scoped);

const findPullOwner = (graph: Graph, issue: number) =>
  Effect.gen(function* () {
    const runs = yield* Effect.flatMap(Store, s => s.list());
    const open = yield* findSubjects({ state: 'open' });
    const owner = runs.find(r => {
      const w = graph.workflows[r.workflow];
      return w && findRunPull(w, r, open)?.number === issue;
    });
    return owner ? readIssueNumber(owner.subject) : issue;
  });

const placeOnRun = <C extends VerbCall>(call: C, run: Run) => ({
  ...call,
  issue: call.issue ?? readIssueNumber(run.subject),
});

const refuse = (why: string, busy?: true) => new TrackerError({ message: why, ...(busy && { busy }) });

const startVerbRun = (graph: Graph, call: VerbCall, meta: { meta?: NonNullable<Run['meta']> }) =>
  Effect.gen(function* () {
    if (call.workflow === undefined || call.issue === undefined)
      return yield* refuse('start takes a workflow and an issue');
    const { files = {}, ...traced } = call;
    const bad = Object.keys(files).find(path => !isPlainPath(path));
    if (bad !== undefined) return yield* refuse(`start file ${bad} is not a plain relative path`);
    if (Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0) > maxPluginFileBytes)
      return yield* refuse(`start files are over ${maxPluginFileBytes} bytes`);
    if (!(yield* restoreRuns)) return yield* refuse('the tracker could not give back its runs');
    const { text } = call.input;
    const w = graph.workflows[call.workflow];
    const runs = yield* Effect.flatMap(Store, s => s.list());
    const { step, ...kept } = call.input.step || !w ? { step: call.input.step } : findResumedStart(runs, w, call.issue);
    const p = { kind: 'run' as const, workflow: call.workflow, issue: call.issue, ...(step && { step }) };
    const caller = { id: call.source.origin };
    const refused = yield* findUndispatchable(graph, caller, [p], true);
    if (refused.length) return yield* refuse(refused[0]!.reason!);
    const { comment, under } = call.input;
    const seed = {
      ...kept,
      ...(text && { replyTo: [{ issue: p.issue, ...(comment && { id: comment }), ...(under && { under }) }] }),
      ...meta,
    };
    const child = yield* startProposedRun(graph, caller, p, seed, call.at);
    if (!child)
      return yield* refuse(`could not start ${p.workflow} on #${p.issue}: a live run holds it or its run id was taken`);
    const store = yield* Store;
    const dir = join(store.getRunDir(child.id), 'files');
    yield* Effect.forEach(Object.entries(files), ([path, body]) =>
      Effect.tryPromise({
        try: () => writeFileUnder(dir, path, body),
        catch: e => new TrackerError({ message: `start file ${path}: ${formatCause(e)}` }),
      })
    );
    yield* writeReceivedEvents(child, [], child.started);
    if (text) yield* queueVerbCall(child, { ...traced, at: child.started }, meta.meta);
    return [yield* writeStatus(w!, child, graph)];
  });

const tellRun = (graph: Graph, call: VerbCall, meta?: Run['meta']) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const run = yield* store.get(call.run!);
    const w = run && graph.workflows[run.workflow];
    if (!run || !w || call.input.comment === undefined) return undefined;
    if (run.workflow === findRouter(graph)?.name) return yield* refuse(`the router run ${run.id} takes no answer`);
    const step = w.steps.find(s => s.name === run.step);
    const human = step !== undefined && isHumanWaitStep(step);
    if (run.status === 'waiting' && run.waiting && run.waiting.on !== 'engine' && !human)
      return yield* refuse(`run ${run.id} is busy`, true);
    if (!isRunDone(run)) return undefined;
    if (!w.steps.some(isHumanWaitStep) && call.at > (run.ended ?? ''))
      return yield* refuse(`nothing can answer run ${run.id}`);
    const locked = yield* readLockedRun(run.id);
    if (!locked) return yield* refuse(`run ${run.id} is busy`, true);
    if (locked.archived) return yield* refuse(`run ${run.id} is archived`);
    yield* queueVerbCall(locked, placeOnRun(call, run), meta);
    const marked = { ...locked, pendingComments: true as const };
    yield* store.put(marked);
    return [marked];
  }).pipe(Effect.scoped);

const archiveRun = (graph: Graph, call: VerbCall, id = call.run ?? '') =>
  Effect.gen(function* () {
    const store = yield* Store;
    yield* store.lock(id);
    const run = yield* store.get(id);
    if (!run || !isOnSubject(run)) return yield* refuse(`no run ${id}`);
    const refused = findCommandRefusal(graph, call.source.actor, call.verb);
    if (refused) return yield* refuse(refused);
    const archive = call.verb === 'archive';
    if (archive === (run.archived !== undefined)) return [run];
    if (!isRunDone(run)) return yield* refuse(`run ${id} is ${run.status}; only an ended run can be archived`);
    const { archived: _archived, ...kept } = run;
    const next = archive ? { ...run, archived: call.at } : kept;
    yield* store.put(next);
    const text = `Run ${id} of ${run.workflow} was archived. It ended ${run.status}${run.reason ? `: ${run.reason}` : ''}.`;
    const { run: _run, ...start } = { ...placeOnRun(call, run), verb: 'start', input: { text } };
    const allowed = (w: Workflow) =>
      w.on.archived !== undefined && !findCommandRefusal(graph, call.source.actor, w.name);
    const workflows = archive ? Object.values(graph.workflows).filter(allowed) : [];
    yield* Effect.forEach(workflows, w => startVerbRun(graph, { ...start, workflow: w.name }, {}));
    return [next];
  }).pipe(Effect.scoped);

export const runInstruction = (
  graph: Graph,
  call: Instruction,
  meta?: Run['meta'],
  queue?: boolean
): Effect.Effect<RunRecord[], TrackerError | StoreError, Services> =>
  Effect.gen(function* () {
    if (!('verb' in call)) {
      const { checks, kind: _kind, issue, ...where } = call;
      const unknown = checks.filter(name => !(name in graph.checks));
      if (unknown.length) return yield* new TrackerError({ message: `the graph has no check ${unknown.join(', ')}` });
      const ended = (yield* Effect.flatMap(Store, s => s.listRecords(where))).filter(
        r => isRunDone(r) && isRunOn(r, issue) && !r.archived
      );
      const runs = yield* Effect.forEach(ended, r => runLaterChecks(graph, r.id, [...checks]), {
        concurrency: graph.limits.parallel,
      });
      return runs.filter(r => r !== undefined);
    }
    const supplied = yield* parseRunMeta(meta);
    if (!call.source.trusted) return yield* refuse(`${call.source.actor} may not ${call.verb}`);
    if (archiveVerbs.includes(call.verb)) return yield* archiveRun(graph, call);
    if (call.run && (yield* Effect.flatMap(Store, s => s.get(call.run!)))?.archived)
      return yield* refuse(`run ${call.run} is archived`);
    if (call.verb === 'resume' && call.issue === undefined && call.run === undefined) {
      const parked = (yield* Effect.flatMap(Store, s => s.list())).filter(r => verbTable.resume.apply(r));
      return yield* Effect.forEach(parked, r => resumeRun(graph, r.id));
    }
    if (call.verb === 'start') return yield* startVerbRun(graph, call, supplied);
    if (call.files) return yield* refuse(`${call.verb} takes no files`);
    if (call.verb === 'answer' && call.run !== undefined) {
      const changed = yield* tellRun(graph, call, supplied.meta);
      if (changed) return changed;
    }
    const owned = call.issue === undefined ? call : { ...call, issue: yield* findPullOwner(graph, call.issue) };
    const queued = yield* pickCallRun(graph, owned);
    if ('why' in queued) return yield* refuse(queued.why);
    if (call.input.under !== undefined) {
      const issue = yield* readSubject(call.issue ?? queued.issue);
      if (!issue.pull || !issue.events.some(m => m.comment?.id === call.input.under && m.comment?.path !== undefined))
        return yield* refuse(`no review comment ${call.input.under} on #${issue.number}`);
    }
    const placed = { ...call, issue: call.issue ?? queued.issue };
    const handler = isVerb(call.verb) ? verbTable[call.verb] : undefined;
    const target = queued.run;
    if (call.verb === 'wake' && target && !verbTable.wake.apply(target)) return [target];
    const w = target && graph.workflows[target.workflow];
    if (target && w && handler && 'apply' in handler && !handler.apply(target, call.input as never, call.source, w))
      return yield* refuse(`${call.verb} does not apply to run ${target.id} while it is ${target.status}`);
    if (queued.run) {
      yield* queueVerbCall(queued.run, placed, supplied.meta);
      runCallWaiters((yield* Store).getRunDir(queued.run.id));
    } else if (call.verb !== 'restart' && (call.verb !== 'answer' || call.run !== undefined))
      return yield* refuse(`no live run on #${queued.issue} to ${call.verb}`);
    if (queue && queued.run) return [queued.run];
    const sync = { issue: queued.issue, marked: true, meta: supplied.meta, calls: [placed] };
    return yield* syncIssue(graph, queue ? { ...sync, fork: () => Effect.void } : sync);
  });

export const runGatedInstruction = (
  graph: Graph,
  call: Instruction,
  gates = new Map<number, Semaphore.Semaphore>(),
  meta?: Run['meta'],
  queue?: boolean,
  fork?: DriveFork
) =>
  Effect.gen(function* () {
    const id = 'run' in call ? call.run : undefined;
    const run = id === undefined ? undefined : yield* Effect.flatMap(Store, s => s.get(id));
    const given = 'issue' in call ? call.issue : undefined;
    const issue = run
      ? readIssueNumber(run.subject)
      : given !== undefined && 'verb' in call && call.verb !== 'start'
        ? yield* findPullOwner(graph, given)
        : given;
    const driven = runInstruction(graph, call, meta, queue);
    const runs = yield* issue === undefined || (queue && run) ? driven : getGate(gates, issue).withPermits(1)(driven);
    const findParentIssues = (touched: readonly RunRecord[]) =>
      Effect.gen(function* () {
        const store = yield* Store;
        const ended = touched.filter(r => isRunDone(r) && r.parent !== undefined);
        const parents = yield* Effect.forEach(ended, r => store.get(r.parent!));
        return parents.filter(p => p?.status === 'waiting' && isOnSubject(p)).map(p => readIssueNumber(p!.subject));
      });
    const tag = 'id' in call ? call.id : undefined;
    const drive = (n: number): Effect.Effect<undefined, never, Services> =>
      syncIssue(graph, { issue: n, marked: true, fork }).pipe(
        getGate(gates, n).withPermits(1),
        Effect.flatMap(findParentIssues),
        Effect.flatMap(parents => Effect.forEach(new Set(parents), p => fork!(`${tag}:${p}`, drive(p)))),
        Effect.catch(e => Effect.logError(`drive #${n}`, e)),
        Effect.as(undefined)
      );
    if (queue && fork && tag)
      yield* Effect.forEach(new Set(runs.filter(isOnSubject).map(r => readIssueNumber(r.subject))), n =>
        fork(`${tag}:${n}`, drive(n))
      );
    return runs;
  });
