import { getSha } from '../hash.ts';
import { runStoredRestart } from './restart.ts';
import type { Sandbox } from '../sandbox.ts';
import { Effect, Option, Schedule, type Semaphore, Stream } from 'effect';
import { makeOpenListing, runSubjectEffect, Subjects, TrackerError } from '../subjects.ts';
import { type Graph } from '../folder.ts';
import { type Instruction, type VerbCall, isRunOn, isSameSubject, makeSubject, readIssueNumber } from '../event.ts';
import { isLockHeld, readLockedRun, Store, type StoreError } from '../store.ts';
import { makeOutcomeLine } from '../trace.ts';
import { transition, isHumanWaitStep, isRunDone } from '../workflow.ts';
import { findCalls, findUntakenCalls, archiveVerbs, findCommandRefusal, isVerb, verbTable } from '../verbs.ts';
import { type Services, runSessionEffect } from './execute.ts';
import { runSteps } from './steps.ts';
import { runLaterChecks } from './check.ts';
import { writeArchive } from './archive.ts';
import { pickMovedRun, writeRun } from './settle.ts';
import {
  findResumedStart,
  findUndispatchable,
  pickCallRun,
  readOwner,
  startRecordRun,
  startWorkflowRun,
} from './start.ts';
import { findRouter, queueVerbCall, runCallWaiters, writeHandled } from './events.ts';
import { isPlainPath, maxPluginFileBytes } from '../read.ts';
import { isOnSubject, type Run, type RunRecord } from '../record.ts';

import { type DriveFork, syncIssue } from './sync.ts';
import { getGate } from './scan.ts';
import { readRunGraph } from './definition.ts';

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
    const workflow = (yield* readRunGraph(graph, run)).workflows[run.workflow];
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
        Effect.retry({ while: isLockHeld, schedule: Schedule.spaced('50 millis') }),
        Effect.andThen(s.get(id)),
        Effect.scoped
      )
  );

const refuse = (why: string, busy?: true) => new TrackerError({ message: why, ...(busy && { busy }) });

const readStartInput = (call: VerbCall) =>
  Effect.gen(function* () {
    const { files = {}, ...traced } = call;
    const bad = Object.keys(files).find(path => !isPlainPath(path));
    if (bad !== undefined) return yield* refuse(`start file ${bad} is not a plain relative path`);
    if (Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0) > maxPluginFileBytes)
      return yield* refuse(`start files are over ${maxPluginFileBytes} bytes`);
    const { text } = call.input;
    return { files, traced, text };
  });

const startRecordCall = (graph: Graph, call: VerbCall) =>
  Effect.gen(function* () {
    const workflow = call.workflow && graph.workflows[call.workflow];
    const step = call.input.step;
    if (!workflow || (step !== undefined && !workflow.steps.some(s => s.name === step)))
      return yield* refuse('the graph has no requested workflow or step');
    const denied = findCommandRefusal(graph, call.source.actor, workflow.name);
    if (denied) return yield* refuse(denied);
    const { files, traced, text } = yield* readStartInput(call);
    const run = yield* startRecordRun(
      graph,
      { workflow: workflow.name, ...(step && { step }) },
      {
        started: call.at,
        startKey: call.id,
        ...(call.source.origin === 'run' && { parent: call.source.actor }),
      },
      { files, input: call.input, inputs: true, ...(text && { call: traced }) }
    );
    if (!run) return yield* refuse(`could not start ${workflow.name}: taken run id`);
    return [run];
  });

const startVerbRun = (graph: Graph, call: VerbCall) =>
  Effect.gen(function* () {
    if (call.workflow === undefined || call.issue === undefined)
      return yield* refuse('start takes a workflow and an issue');
    const { files, traced, text } = yield* readStartInput(call);
    const { comment } = call.input;
    const w = graph.workflows[call.workflow];
    const subject = makeSubject((yield* Subjects).tracker, call.issue);
    const runs = (yield* Effect.flatMap(Store, s => s.list())).filter(r => isSameSubject(r, { subject }));
    const { step, ...kept } = call.input.step || !w ? { step: call.input.step } : findResumedStart(runs, w);
    const p = { kind: 'run' as const, workflow: call.workflow, issue: call.issue, ...(step && { step }) };
    const refused = yield* findUndispatchable(graph, { id: call.source.origin }, [p], true);
    if (refused.length) return yield* refuse(refused[0]!.reason!);
    const seed = {
      ...kept,
      ...(text && { replyTo: [{ issue: p.issue, ...(comment && { id: comment }) }] }),
      parent: call.source.origin,
      started: call.at,
      startKey: call.id,
    };
    const child = yield* startWorkflowRun(graph, p, seed, {
      files,
      input: call.input,
      inputs: true,
      ...(text && { call: traced }),
    });
    if (!child) return yield* refuse(`could not start ${p.workflow} on #${p.issue}: live run or taken id`);
    return [child];
  });

const tellRun = (graph: Graph, call: VerbCall) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const run = yield* store.get(call.run!);
    const w = run && (yield* readRunGraph(graph, run)).workflows[run.workflow];
    if (!run || !w || call.input.comment === undefined) return undefined;
    if (run.workflow === findRouter(graph)?.name) return yield* refuse(`the router run ${run.id} takes no answer`);
    const step = w.steps.find(s => s.name === run.step);
    const human = step !== undefined && isHumanWaitStep(step);
    if (run.status === 'waiting' && run.waiting && 'on' in run.waiting && run.waiting.on !== 'engine' && !human)
      return yield* refuse(`run ${run.id} is busy`, true);
    if (!isRunDone(run)) return undefined;
    if (!w.steps.some(isHumanWaitStep) && call.at > (run.ended ?? ''))
      return yield* refuse(`nothing can answer run ${run.id}`);
    const locked = yield* readLockedRun(run.id);
    if (!locked) return yield* refuse(`run ${run.id} is busy`, true);
    if (locked.archived) return yield* refuse(`run ${run.id} is archived`);
    yield* queueVerbCall(locked, call);
    const marked = { ...locked, pendingCalls: true as const };
    yield* store.put(marked);
    return [marked];
  }).pipe(Effect.scoped);

const findAcceptedRun = (call: VerbCall) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const subject = call.issue === undefined ? undefined : makeSubject((yield* Subjects).tracker, call.issue);
    const listed = subject ? (yield* store.list()).filter(r => isSameSubject(r, { subject })) : [];
    for (const r of call.run === undefined ? listed : [yield* store.get(call.run)])
      if (r && (yield* Stream.runCollect(store.read(r.id))).some(t => 'call' in t && t.call.id === call.id)) return r;
    return undefined;
  });

const runStoredChecks = (graph: Graph, call: Extract<Instruction, { kind: 'check' }>, owner?: string) =>
  Effect.gen(function* () {
    const { checks, kind: _kind, issue, ...where } = call;
    const unknown = checks.filter(name => !(name in graph.checks));
    if (unknown.length) return yield* new TrackerError({ message: `the graph has no check ${unknown.join(', ')}` });
    const ended = (yield* Effect.flatMap(Store, s => s.listRecords(where))).filter(
      r =>
        isRunDone(r) &&
        !r.archived &&
        (issue === undefined
          ? !r.subject || r.subject.plugin === owner
          : isRunOn(r, makeSubject({ plugin: owner ?? '' }, issue)))
    );
    const runs = yield* Effect.forEach(ended, r => runLaterChecks(graph, r.id, [...checks]), {
      concurrency: graph.limits.parallel,
    });
    return runs.filter(r => r !== undefined);
  });

const dispatchInstruction = (
  configured: Graph,
  call: Instruction,
  queue?: boolean,
  placed?: Run
): Effect.Effect<RunRecord[], TrackerError | StoreError, Services> =>
  Effect.gen(function* () {
    if ('verb' in call && call.run) {
      const named = yield* Effect.flatMap(Store, store => store.getRecord(call.run!));
      if (named && isOnSubject(named) && named.subject.plugin !== (yield* Subjects).tracker.plugin)
        return yield* refuse(`run ${call.run} belongs to another subject owner`);
    }
    const prior =
      'verb' in call && call.verb === 'restart' && call.run
        ? yield* Effect.flatMap(Store, store => store.get(call.run!))
        : undefined;
    const graph = prior ? yield* readRunGraph(configured, prior) : configured;
    if (!('verb' in call)) return yield* runStoredChecks(graph, call, (yield* Subjects).tracker.plugin);
    if (!call.source.trusted) return yield* refuse(`${call.source.actor} may not ${call.verb}`);
    if (call.run && (yield* Effect.flatMap(Store, store => store.getRecord(call.run!)))?.checkRequest)
      return yield* refuse(`run ${call.run} is finishing accepted checks`, true);
    if (archiveVerbs.includes(call.verb)) return yield* writeArchive(graph, call);
    if (call.run && (yield* Effect.flatMap(Store, s => s.get(call.run!)))?.archived)
      return yield* refuse(`run ${call.run} is archived`);
    if (call.verb === 'resume' && call.run !== undefined) return [yield* resumeRun(graph, call.run, call)];
    if (call.verb === 'resume' && call.issue === undefined) {
      const owner = (yield* Subjects).tracker.plugin;
      const parked = (yield* Effect.flatMap(Store, s => s.list())).filter(
        r => r.subject.plugin === owner && verbTable.resume.apply(r)
      );
      return yield* Effect.forEach(parked, r => resumeRun(graph, r.id));
    }
    if (call.verb === 'start') return yield* startVerbRun(graph, call);
    if (call.files) return yield* refuse(`${call.verb} takes no files`);
    const accepted = yield* findAcceptedRun(call);
    if (accepted) return [accepted];
    if (call.verb === 'answer' && call.run !== undefined) {
      const changed = yield* tellRun(graph, call);
      if (changed) return changed;
    }
    const queued = yield* pickCallRun(graph, call, placed);
    if ('why' in queued) return yield* refuse(queued.why, 'busy' in queued || undefined);
    if (placed && !queued.run) return yield* refuse(`run ${placed.id} is busy`, true);
    const handler = isVerb(call.verb) ? verbTable[call.verb] : undefined;
    const target = queued.run;
    if (target?.checkRequest) return yield* refuse(`run ${target.id} is finishing accepted checks`, true);
    const w = target && (yield* readRunGraph(graph, target)).workflows[target.workflow];
    if (target && w && handler && 'apply' in handler && !handler.apply(target, call.input as never, call.source, w))
      return yield* refuse(`${call.verb} does not apply to run ${target.id} while it is ${target.status}`);
    const named = target && call.verb !== 'stop' ? { ...call, run: target.id } : call;
    if (target) {
      yield* queueVerbCall(target, named);
      runCallWaiters((yield* Store).getRunDir(target.id));
    } else if (call.verb !== 'restart' && (call.verb !== 'answer' || call.run !== undefined))
      return yield* refuse(`no live run on #${queued.issue} to ${call.verb}`);
    if (queue && target) return [target];
    const sync = { issue: queued.issue, marked: true, calls: [named] };
    return yield* syncIssue(graph, queue ? { ...sync, fork: () => Effect.void } : sync);
  });

const runSubjectInstruction = (
  graph: Graph,
  given: Instruction,
  queue?: boolean,
  gates = new Map<string, Semaphore.Semaphore>(),
  fork?: DriveFork
) =>
  Effect.gen(function* () {
    const { tracker } = yield* Subjects;
    const { listing } = yield* makeOpenListing();
    const placing = Effect.gen(function* () {
      return 'verb' in given ? yield* readOwner(graph, given, listing) : { call: given, placed: undefined };
    });
    const { call } = yield* placing;
    const driven = Effect.flatMap(placing, fresh =>
      Object.is(fresh.call.issue, call.issue)
        ? dispatchInstruction(graph, fresh.call, queue, fresh.placed)
        : Effect.fail(refuse(`the owner of #${call.issue} changed`, true))
    );
    const gate = 'issue' in call && !(queue && 'run' in call && call.run) && call.issue;
    const runs = yield* gate ? getGate(gates, makeSubject(tracker, gate)).withPermits(1)(driven) : driven;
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
        getGate(gates, makeSubject(tracker, n)).withPermits(1),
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
    if (queue && fork && tag)
      yield* Effect.forEach(new Set(runs.filter(isOnSubject).map(r => readIssueNumber(r.subject))), n =>
        fork(`${tag}:${n}`, drive(n, stopped))
      );
    return runs;
  });

const runRecordSteps = (graph: Graph, run: RunRecord) =>
  runSteps(graph.workflows[run.workflow]!, run, graph).pipe(
    Effect.catchIf(isLockHeld, () => Effect.succeed({ run })),
    Effect.map(result => result.run)
  );

const runRecordInstruction = (
  graph: Graph,
  call: VerbCall,
  queue?: boolean
): Effect.Effect<RunRecord[], TrackerError | StoreError, Store | Sandbox> =>
  Effect.gen(function* () {
    if (!call.source.trusted) return yield* refuse(`${call.source.actor} may not ${call.verb}`);
    const refused = findCommandRefusal(graph, call.source.actor, call.verb);
    if (refused) return yield* refuse(refused);
    if (call.verb === 'start') {
      const started = yield* startRecordCall(graph, call);
      if (queue) return started;
      return yield* Effect.forEach(started, run => runRecordSteps(graph, run));
    }
    if (call.files) return yield* refuse(`${call.verb} takes no files`);
    const store = yield* Store;
    const run = call.run === undefined ? undefined : yield* store.getRecord(call.run);
    if (!run || (isOnSubject(run) && !(call.verb === 'restart' && (run.workspace || run.opener))))
      return yield* refuse(`no source-free run ${call.run}`);
    if (run.pendingStart || run.checkRequest) return yield* refuse(`run ${run.id} is busy`, true);
    if (
      call.verb !== 'restart' &&
      findUntakenCalls(yield* Stream.runCollect(store.read(run.id))).some(prior => prior.verb === 'restart')
    )
      return yield* refuse(`run ${run.id} is finishing a restart`, true);
    if (archiveVerbs.includes(call.verb)) return yield* writeArchive(graph, call);
    if (call.verb === 'restart') {
      const operation = { ...call, id: getSha(JSON.stringify(['restart', call.source.origin, run.id, call.id])) };
      const accepted = yield* runStoredRestart(graph, operation, true);
      runCallWaiters(store.getRunDir(run.id));
      const child = yield* runStoredRestart(graph, operation).pipe(
        Effect.catchIf(
          error => error._tag === 'TrackerError' && error.busy === true,
          () => Effect.succeed(undefined)
        )
      );
      if (!child) return [accepted];
      if (queue) return [child];
      const saved = yield* readRunGraph(graph, child);
      return [yield* runRecordSteps(saved, child)];
    }
    if (run.archived) return yield* refuse(`run ${run.id} is archived`);
    const saved = yield* readRunGraph(graph, run);
    const w = saved.workflows[run.workflow];
    if (!w) return yield* refuse(`the saved graph has no workflow ${run.workflow}`);
    const named = { ...call, run: run.id, ...(call.verb === 'answer' && { verb: 'input' }) };
    const handler = isVerb(named.verb) ? verbTable[named.verb] : undefined;
    if (
      named.verb !== 'input' &&
      (!handler || !('apply' in handler) || !handler.apply(run, named.input as never, named.source, w))
    )
      return yield* refuse(`${named.verb} does not apply to run ${run.id} while it is ${run.status}`);
    yield* queueVerbCall(run, named);
    runCallWaiters(store.getRunDir(run.id));
    if (queue) return [run];
    return [yield* runRecordSteps(saved, run)];
  });

export const runInstruction = (...args: Parameters<typeof runSubjectInstruction>) =>
  Effect.gen(function* () {
    const [graph, call, queue] = args;
    if (!('verb' in call)) {
      const source = yield* Effect.serviceOption(Subjects);
      return yield* runStoredChecks(graph, call, Option.isSome(source) ? source.value.tracker.plugin : undefined);
    }
    const run =
      'verb' in call && call.run !== undefined
        ? yield* Effect.flatMap(Store, store => store.getRecord(call.run!))
        : undefined;
    if (call.verb === 'restart' && run && isOnSubject(run) && (run.workspace || run.opener))
      return yield* runSubjectEffect(
        Effect.flatMap(Subjects, source =>
          run.subject.plugin === source.tracker.plugin
            ? runRecordInstruction(graph, call, queue)
            : refuse(`run ${run.id} belongs to another subject owner`)
        )
      );
    if ('verb' in call && ((call.verb === 'start' && call.issue === undefined) || (run && !isOnSubject(run))))
      return yield* runRecordInstruction(graph, call, queue);
    return yield* runSessionEffect(runSubjectEffect(runSubjectInstruction(...args)));
  });
