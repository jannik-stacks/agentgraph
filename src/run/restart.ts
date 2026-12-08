import { OpenWorkspace, CloseWorkspace } from '../requests.ts';
import { LockHeldError } from '../owner.ts';
import { isDeepStrictEqual } from 'node:util';
import { Effect, Stream, Schema, Result } from 'effect';
import type { VerbCall } from '../event.ts';
import type { Graph } from '../folder.ts';
import { Store } from '../store.ts';
import { TrackerError } from '../subjects.ts';
import { makeOutcomeLine } from '../trace.ts';
import { findCalls, findCommandRefusal, findUntakenCalls, verbTable } from '../verbs.ts';
import { isRunDone, transition } from '../workflow.ts';
import { readRunGraph } from './definition.ts';
import { queueVerbCall, writeHandled } from './events.ts';
import { writeRun } from './settle.ts';
import { readRunInput, startRecordRun } from './start.ts';

const refuse = (message: string, busy?: true) => new TrackerError({ message, ...(busy && { busy }) });

export const runStoredRestart = (graph: Graph, call: VerbCall, queue?: true) =>
  Effect.gen(function* () {
    const store = yield* Store;
    if (!call.run || !call.source.trusted) return yield* refuse('restart requires a trusted run target');
    const id = call.run;
    const lock = (kind?: string) =>
      store.lock(id, kind).pipe(
        Effect.catchIf(
          error => error.cause instanceof LockHeldError,
          () => refuse(`run ${id} is busy`, true)
        )
      );
    yield* lock(queue ? 'calls' : undefined);
    if (!queue) yield* lock('calls');
    const run = yield* store.getRecord(id);
    if (!run || (run.subject && !run.workspace && !run.opener) || run.archived)
      return yield* refuse(`no available source-free run ${id}`);
    const owner = run.workspace?.owner ?? run.opener;
    if (
      owner &&
      [OpenWorkspace, CloseWorkspace].some(request => graph.registry.handlers.get(request._tag)?.plugin !== owner)
    )
      return yield* refuse(`saved workspace owner ${owner} is not configured`);
    if (run.pendingStart || run.checkRequest) return yield* refuse(`run ${id} is busy`, true);
    const saved = yield* readRunGraph(graph, run);
    const workflow = saved.workflows[run.workflow];
    if (!workflow) return yield* refuse(`the saved graph has no workflow ${run.workflow}`);
    const denied =
      findCommandRefusal(graph, call.source.actor, 'restart') ??
      findCommandRefusal(graph, call.source.actor, workflow.name);
    if (denied) return yield* refuse(denied);
    const selected = Schema.decodeUnknownResult(verbTable.restart.input, { onExcessProperty: 'error' })(call.input);
    if (Result.isFailure(selected)) return yield* refuse(selected.failure.message);
    const original = yield* readRunInput(run);
    const input = { ...original.input, ...selected.success };
    const step = input.step;
    if (step !== undefined && !workflow.steps.some(candidate => candidate.name === step))
      return yield* refuse(`${workflow.name} has no step ${step}`);
    const lines = yield* Stream.runCollect(store.read(id));
    const before = findCalls(lines).find(prior => prior.id === call.id);
    if (before && !isDeepStrictEqual(before.input, call.input))
      return yield* refuse('restart key already used with other input');
    if (findUntakenCalls(lines).some(prior => prior.verb === 'restart' && prior.id !== call.id))
      return yield* refuse(`run ${id} is finishing another restart`, true);
    const accepted = before ?? call;
    yield* queueVerbCall(run, accepted);
    if (queue) return run;
    if (!isRunDone(run)) {
      const outcome = verbTable.restart.apply(run)!;
      const stopped = transition(workflow, run, outcome);
      yield* store.trace(id, makeOutcomeLine(run.step, outcome, stopped));
      yield* writeRun(saved, stopped);
    }
    const child = yield* startRecordRun(
      saved,
      { workflow: workflow.name, ...(step && { step }) },
      {
        ...(run.subject && { subject: run.subject }),
        ...(owner && { opener: owner }),
        parent: id,
        started: accepted.at,
        startKey: `restart-${accepted.id}`,
      },
      {
        inputs: true,
        input,
        files: original.files,
        call: { ...accepted, id: `${accepted.id}-start`, verb: 'start', workflow: workflow.name, input },
      }
    );
    if (!child) return yield* refuse(`could not restart run ${id}`);
    if (!lines.some(line => 'handled' in line && line.handled.events.includes(call.id)))
      yield* writeHandled(run, [call]);
    return child;
  }).pipe(Effect.scoped);
