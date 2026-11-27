import { join } from 'node:path';
import { Effect, Stream } from 'effect';
import { Tracker, findBranchPull } from '../tracker.ts';
import { type Graph } from '../folder.ts';
import type { VerbCall } from '../event.ts';
import { Store } from '../store.ts';
import { makeOutcomeLine } from '../trace.ts';
import { transition, isRunDone } from '../workflow.ts';
import { verbTable } from '../verbs.ts';
import { type Services } from './execute.ts';
import { runLaterChecks } from './check.ts';
import { writeMovedStatus } from './settle.ts';
import { findUndispatchable, pickCallRun, queueVerbCall, startProposedRun } from './start.ts';
import { formatCause, type Run, type RunRecord, type StoreError, TrackerError } from '../types.ts';
import { isPlainPath, maxPluginFileBytes, writeFileUnder } from '../read.ts';

import { formatRunBranch } from './events.ts';
import { parseRunMeta, syncIssue } from './sync.ts';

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
    const open = yield* Effect.flatMap(Tracker, t => t.issues({ state: 'open' }));
    const owner = runs.find(r => {
      const w = graph.workflows[r.workflow];
      return w && findBranchPull(open, formatRunBranch(w, r, open))?.number === issue;
    });
    return owner?.issue ?? issue;
  });

const refuse = (why: string) => new TrackerError({ message: why });

const startVerbRun = (graph: Graph, call: VerbCall, meta: { meta?: NonNullable<Run['meta']> }) =>
  Effect.gen(function* () {
    if (call.workflow === undefined || call.issue === undefined)
      return yield* refuse('start takes a workflow and an issue');
    const { files = {}, ...traced } = call;
    const bad = Object.keys(files).find(path => !isPlainPath(path));
    if (bad !== undefined) return yield* refuse(`start file ${bad} is not a plain relative path`);
    if (Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0) > maxPluginFileBytes)
      return yield* refuse(`start files are over ${maxPluginFileBytes} bytes`);
    const { text, step } = call.input;
    const p = { kind: 'run' as const, workflow: call.workflow, issue: call.issue, ...(step && { step }) };
    const refused = yield* findUndispatchable(graph, { id: call.source.actor }, [p], true);
    if (refused.length) return yield* refuse(refused[0]!.reason!);
    const child = yield* startProposedRun(graph, { id: call.source.actor }, p, {
      ...(text && { replyTo: [{ issue: p.issue }] }),
      ...meta,
    });
    if (!child) return yield* refuse(`could not start ${p.workflow} on #${p.issue}: its run id was taken`);
    const store = yield* Store;
    const dir = join(store.getRunDir(child.id), 'files');
    yield* Effect.forEach(Object.entries(files), ([path, body]) =>
      Effect.tryPromise({
        try: () => writeFileUnder(dir, path, body),
        catch: e => new TrackerError({ message: `start file ${path}: ${formatCause(e)}` }),
      })
    );
    if (text)
      yield* store.trace(child.id, {
        at: child.started,
        step: child.step,
        call: { ...traced, at: child.started },
        ...meta,
      });
    return [child];
  });

const runVerb = (
  graph: Graph,
  call: VerbCall,
  meta?: Run['meta']
): Effect.Effect<RunRecord[], TrackerError | StoreError, Services> =>
  Effect.gen(function* () {
    const supplied = yield* parseRunMeta(meta);
    if (!call.source.trusted) return yield* refuse(`${call.source.actor} may not ${call.verb}`);
    if (call.verb === 'resume' && call.issue === undefined) {
      const parked = (yield* Effect.flatMap(Store, s => s.list())).filter(r => verbTable.resume.apply(r));
      const ids = call.run === undefined ? parked.map(r => r.id) : [call.run];
      return yield* Effect.forEach(ids, id => resumeRun(graph, id));
    }
    if (call.verb === 'start') return yield* startVerbRun(graph, call, supplied);
    if (call.files) return yield* refuse(`${call.verb} takes no files`);
    const owned = call.issue === undefined ? call : { ...call, issue: yield* findPullOwner(graph, call.issue) };
    const queued = yield* pickCallRun(graph, owned);
    if ('why' in queued) return yield* refuse(queued.why);
    const tracker = yield* Tracker;
    if (call.input.under !== undefined) {
      const issue = yield* tracker.issue(call.issue ?? queued.issue);
      if (!issue.pull || !issue.events.some(m => m.comment?.id === call.input.under && m.comment?.path !== undefined))
        return yield* refuse(`no review comment ${call.input.under} on #${issue.number}`);
    }
    const placed = { ...call, issue: call.issue ?? queued.issue };
    if (queued.run) yield* queueVerbCall(queued.run, placed, supplied.meta);
    else if (call.verb !== 'answer' && call.verb !== 'restart')
      return yield* refuse(`no live run on #${queued.issue} to ${call.verb}`);
    return yield* syncIssue(graph, queued.issue, true, 0, supplied.meta, undefined, undefined, [placed]).pipe(
      Effect.provideService(Tracker, { ...tracker, readEvents: () => Stream.empty })
    );
  });

export const runInstruction = (
  graph: Graph,
  instruction: Instruction,
  meta?: Run['meta']
): Effect.Effect<RunRecord[], TrackerError | StoreError, Services> =>
  Effect.gen(function* () {
    if ('verb' in instruction) return yield* runVerb(graph, instruction, meta);
    const { checks, kind: _kind, ...where } = instruction;
    const unknown = checks.filter(name => !(name in graph.checks));
    if (unknown.length) return yield* new TrackerError({ message: `the graph has no check ${unknown.join(', ')}` });
    const ended = (yield* Effect.flatMap(Store, s => s.listRecords(where))).filter(isRunDone);
    const runs = yield* Effect.forEach(ended, r => runLaterChecks(graph, r.id, [...checks]), {
      concurrency: graph.limits.parallel,
    });
    return runs.filter(r => r !== undefined);
  });
