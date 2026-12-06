import { Effect, Schedule, type Semaphore, Stream } from 'effect';
import { makeOpenListing, readSubject, TrackerError } from '../subjects.ts';
import { type Graph } from '../folder.ts';
import { type Instruction, type VerbCall, isRunOn, readIssueNumber } from '../event.ts';
import { readLockedRun, Store, type StoreError } from '../store.ts';
import { LockHeldError } from '../owner.ts';
import { makeOutcomeLine } from '../trace.ts';
import { transition, isHumanWaitStep, isRunDone } from '../workflow.ts';
import { archiveVerbs, findCommandRefusal, isVerb, verbTable } from '../verbs.ts';
import { type Services } from './execute.ts';
import { runLaterChecks } from './check.ts';
import { writeArchive } from './archive.ts';
import { pickMovedRun, writeRun } from './settle.ts';
import {
  findResumedStart,
  findUndispatchable,
  pickCallRun,
  queueVerbCall,
  readOwner,
  startWorkflowRun,
} from './start.ts';
import { findCalls, findRouter, runCallWaiters, writeHandled } from './events.ts';
import { isPlainPath, maxPluginFileBytes } from '../read.ts';
import { isOnSubject, type Run, type RunRecord } from '../types.ts';

import { type DriveFork, parseRunMeta, syncIssue } from './sync.ts';
import { getGate } from './scan.ts';

const resumeRun = (graph: Graph, id: string, call?: VerbCall) =>
  Effect.gen(function* () {
    const store = yield* Store;
    yield* store.lock(id);
    const run = yield* store.get(id);
    const outcome = run && verbTable.resume.apply(run);
    if (!run) return yield* new TrackerError({ message: `no run ${id}` });
    const refused = call && findCommandRefusal(graph, call.source.actor, 'resume');
    if (refused) return yield* new TrackerError({ message: refused });
    if (call && findCalls(yield* Stream.runCollect(store.read(id))).some(m => m.id === call.id)) return run;
    if (!outcome) return yield* new TrackerError({ message: `run ${id} is not parked by an engine error` });
    const workflow = graph.workflows[run.workflow];
    if (!workflow?.steps.some(s => s.name === run.step))
      return yield* new TrackerError({ message: `the graph has no step ${run.workflow}/${run.step}` });
    const next = pickMovedRun(run, transition(workflow, run, outcome));
    if (call) yield* queueVerbCall(run, call);
    if (call) yield* writeHandled(run, [call]);
    yield* store.trace(run.id, makeOutcomeLine(run.step, outcome, next));
    return yield* writeRun(graph, next);
  }).pipe(Effect.scoped);

const readUnlockedRun = (id: string) =>
  Effect.flatMap(Store, s =>
    s
      .lock(id)
      .pipe(
        Effect.retry({ while: e => e.cause instanceof LockHeldError, schedule: Schedule.spaced('50 millis') }),
        Effect.andThen(s.get(id)),
        Effect.scoped
      )
  );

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
    const { text } = call.input;
    const w = graph.workflows[call.workflow];
    const runs = yield* Effect.flatMap(Store, s => s.list());
    const { step, ...kept } = call.input.step || !w ? { step: call.input.step } : findResumedStart(runs, w, call.issue);
    const p = { kind: 'run' as const, workflow: call.workflow, issue: call.issue, ...(step && { step }) };
    const refused = yield* findUndispatchable(graph, { id: call.source.origin }, [p], true);
    if (refused.length) return yield* refuse(refused[0]!.reason!);
    const { comment, under } = call.input;
    const seed = {
      ...kept,
      ...(text && { replyTo: [{ issue: p.issue, ...(comment && { id: comment }), ...(under && { under }) }] }),
      ...meta,
      parent: call.source.origin,
      started: call.at,
      startKey: call.id,
    };
    const child = yield* startWorkflowRun(graph, p, seed, { files, inputs: true, ...(text && { call: traced }) });
    if (!child)
      return yield* refuse(
        `could not start ${p.workflow} on #${p.issue}: a live run holds #${p.issue} or its run id was taken`
      );
    return [child];
  });

const tellRun = (graph: Graph, call: VerbCall) =>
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
    yield* queueVerbCall(locked, call);
    const marked = { ...locked, pendingComments: true as const };
    yield* store.put(marked);
    return [marked];
  }).pipe(Effect.scoped);

const findAcceptedRun = (call: VerbCall) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const listed = call.issue === undefined ? [] : (yield* store.list()).filter(r => isRunOn(r, call.issue));
    for (const r of call.run === undefined ? listed : [yield* store.get(call.run)])
      if (r && (yield* Stream.runCollect(store.read(r.id))).some(t => 'call' in t && t.call.id === call.id)) return r;
    return undefined;
  });

const dispatchInstruction = (
  graph: Graph,
  call: Instruction,
  meta?: Run['meta'],
  queue?: boolean,
  placed?: Run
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
    if (archiveVerbs.includes(call.verb)) return yield* writeArchive(graph, call);
    if (call.run && (yield* Effect.flatMap(Store, s => s.get(call.run!)))?.archived)
      return yield* refuse(`run ${call.run} is archived`);
    if (call.verb === 'resume' && call.run !== undefined) return [yield* resumeRun(graph, call.run, call)];
    if (call.verb === 'resume' && call.issue === undefined) {
      const parked = (yield* Effect.flatMap(Store, s => s.list())).filter(r => verbTable.resume.apply(r));
      return yield* Effect.forEach(parked, r => resumeRun(graph, r.id));
    }
    if (call.verb === 'start') return yield* startVerbRun(graph, call, supplied);
    if (call.files) return yield* refuse(`${call.verb} takes no files`);
    const accepted = yield* findAcceptedRun(call);
    if (accepted) return [accepted];
    if (call.verb === 'answer' && call.run !== undefined) {
      const changed = yield* tellRun(graph, call);
      if (changed) return changed;
    }
    const queued = yield* pickCallRun(graph, call, placed);
    if ('why' in queued) return yield* refuse(queued.why);
    if ((placed && !queued.run) || queued.run?.pendingStart)
      return yield* refuse(`run ${placed?.id ?? queued.run?.id} is busy`, true);
    if (call.input.under !== undefined) {
      const issue = yield* readSubject(call.on ?? queued.issue);
      if (!issue.pull || !issue.events.some(m => m.comment?.id === call.input.under && m.comment?.path !== undefined))
        return yield* refuse(`no review comment ${call.input.under} on #${issue.number}`);
    }
    const handler = isVerb(call.verb) ? verbTable[call.verb] : undefined;
    const target = queued.run;
    if (call.verb === 'wake' && target && !verbTable.wake.apply(target)) return [target];
    const w = target && graph.workflows[target.workflow];
    if (target && w && handler && 'apply' in handler && !handler.apply(target, call.input as never, call.source, w))
      return yield* refuse(`${call.verb} does not apply to run ${target.id} while it is ${target.status}`);
    const named = target && call.verb !== 'stop' ? { ...call, run: target.id } : call;
    if (target) {
      yield* queueVerbCall(target, named);
      runCallWaiters((yield* Store).getRunDir(target.id));
    } else if (call.verb !== 'restart' && (call.verb !== 'answer' || call.run !== undefined))
      return yield* refuse(`no live run on #${queued.issue} to ${call.verb}`);
    if (queue && target) return [target];
    const sync = { issue: queued.issue, marked: true, meta: supplied.meta, calls: [named] };
    return yield* syncIssue(graph, queue ? { ...sync, fork: () => Effect.void } : sync);
  });

export const runInstruction = (
  graph: Graph,
  given: Instruction,
  meta?: Run['meta'],
  queue?: boolean,
  gates = new Map<number, Semaphore.Semaphore>(),
  fork?: DriveFork
) =>
  Effect.gen(function* () {
    const { listing } = yield* makeOpenListing();
    const placing = Effect.gen(function* () {
      return 'verb' in given ? yield* readOwner(graph, given, listing) : { call: given, placed: undefined };
    });
    const { call } = yield* placing;
    const driven = Effect.flatMap(placing, fresh =>
      Object.is(fresh.call.issue, call.issue)
        ? dispatchInstruction(graph, fresh.call, meta, queue, fresh.placed)
        : Effect.fail(refuse(`the owner of #${call.issue} changed`, true))
    );
    const gate = 'issue' in call && !(queue && 'run' in call && call.run) && call.issue;
    const runs = yield* gate ? getGate(gates, gate).withPermits(1)(driven) : driven;
    const findParentIssues = (touched: readonly RunRecord[]) =>
      Effect.gen(function* () {
        const store = yield* Store;
        const ended = touched.filter(r => isRunDone(r) && r.parent !== undefined);
        const parents = yield* Effect.forEach(ended, r => store.get(r.parent!));
        return parents.filter(p => p?.status === 'waiting' && isOnSubject(p)).map(p => readIssueNumber(p!.subject));
      });
    const stopped = 'verb' in call && call.verb === 'stop' ? runs.filter(r => r.parent !== undefined) : [];
    const tag = 'id' in call ? call.id : undefined;
    const drive = (n: number, waited: readonly RunRecord[] = []): Effect.Effect<undefined, never, Services> =>
      syncIssue(graph, { issue: n, marked: true, fork }).pipe(
        getGate(gates, n).withPermits(1),
        Effect.flatMap(touched =>
          Effect.map(
            Effect.forEach(waited, r => readUnlockedRun(r.id)),
            late => [...touched, ...late.filter(r => !!r)]
          )
        ),
        Effect.flatMap(findParentIssues),
        Effect.flatMap(parents => Effect.forEach(new Set(parents), p => fork!(`${tag}:${p}`, drive(p)))),
        Effect.catch(e => Effect.logError(`drive #${n}`, e)),
        Effect.as(undefined)
      );
    const idle =
      'verb' in call && call.verb === 'wake' && call.run && runs.some(r => isOnSubject(r) && !verbTable.wake.apply(r));
    if (queue && fork && tag && !idle)
      yield* Effect.forEach(new Set(runs.filter(isOnSubject).map(r => readIssueNumber(r.subject))), n =>
        fork(`${tag}:${n}`, drive(n, stopped))
      );
    return runs;
  });
