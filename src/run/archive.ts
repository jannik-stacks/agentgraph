import { Effect, Stream } from 'effect';
import { type Graph } from '../folder.ts';
import { type VerbCall } from '../event.ts';
import { Store } from '../store.ts';
import { isRunDone } from '../workflow.ts';
import { findCommandRefusal, findUntakenCalls } from '../verbs.ts';
import { startRecordRun } from './start.ts';
import { type RunRecord } from '../record.ts';
import { TrackerError } from '../subjects.ts';

const refuse = (why: string, busy?: true) => new TrackerError({ message: why, ...(busy && { busy }) });

const startPendingRuns = (graph: Graph, run: RunRecord, source: VerbCall['source']) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const runs = run.subject ? yield* store.list({ subject: run.subject }) : [];
    const text = `Run ${run.id} of ${run.workflow} was archived. It ended ${run.status}${run.reason ? `: ${run.reason}` : ''}.`;
    const pending = yield* Effect.filter(run.pendingStarts ?? [], name =>
      Effect.gen(function* () {
        const w = graph.workflows[name];
        const id = `${name}-${run.id}-${run.archived!.replace(/\D/g, '')}`;
        const existing = yield* store.getRecord(id);
        if (!w?.on.archived || (existing && !existing.pendingStart)) return false;
        if (runs.some(r => r.id !== id && r.workflow === name && !isRunDone(r))) return true;
        const at = existing?.started ?? new Date().toISOString();
        const call = { id: `${id}-start`, verb: 'start', workflow: name, input: { text }, at, source };
        const child = yield* startRecordRun(
          graph,
          { workflow: name },
          {
            id,
            started: at,
            parent: run.id,
            startKey: `${id}-archive`,
            ...(run.subject && { subject: run.subject }),
          },
          { call, input: call.input, inputs: true }
        );
        return !child;
      })
    );
    const { pendingStarts: _pendingStarts, ...kept } = run;
    const next = pending.length ? { ...kept, pendingStarts: pending } : kept;
    if (pending.length !== (run.pendingStarts?.length ?? 0)) yield* store.put(next);
    return next;
  });

export const writeArchive = (graph: Graph, call: VerbCall, id = call.run ?? '') =>
  Effect.gen(function* () {
    const store = yield* Store;
    if (!(yield* Effect.isSuccess(store.lock(id)))) return yield* refuse(`run ${id} is busy`, true);
    const run = yield* store.getRecord(id);
    if (!run) return yield* refuse(`no run ${id}`);
    const isWorkspaceRun = !run.subject || run.workspace !== undefined || run.opener !== undefined;
    if (isWorkspaceRun && !(yield* Effect.isSuccess(store.lock(id, 'calls'))))
      return yield* refuse(`run ${id} is busy`, true);
    if (
      isWorkspaceRun &&
      findUntakenCalls(yield* Stream.runCollect(store.read(id))).some(call => call.verb === 'restart')
    )
      return yield* refuse(`run ${id} is finishing a restart`, true);
    const refused = findCommandRefusal(graph, call.source.actor, call.verb);
    if (refused) return yield* refuse(refused);
    const { archived, pendingStarts: _pendingStarts, ...kept } = run;
    if (call.verb === 'unarchive' && archived !== undefined) yield* store.put(kept);
    if (call.verb === 'unarchive') return [kept];
    if (archived !== undefined) return [yield* startPendingRuns(graph, run, call.source)];
    if (!isRunDone(run)) return yield* refuse(`run ${id} is ${run.status}; only an ended run can be archived`);
    const allowed = Object.values(graph.workflows).filter(
      w => w.on.archived !== undefined && !findCommandRefusal(graph, call.source.actor, w.name)
    );
    const next = { ...run, archived: call.at, ...(allowed.length && { pendingStarts: allowed.map(w => w.name) }) };
    yield* store.put(next);
    return [yield* startPendingRuns(graph, next, call.source)];
  }).pipe(Effect.scoped);

export const startArchivedRuns = (graph: Graph, runs: readonly RunRecord[]) =>
  Effect.gen(function* () {
    const owing = runs.filter(r => r.pendingStarts);
    const source = { origin: 'engine', actor: 'engine', trusted: true };
    const warn = (id: string) => Effect.catch((e: unknown) => Effect.logWarning(`archived starts for run ${id}`, e));
    const store = yield* Store;
    yield* Effect.forEach(owing, listed =>
      Effect.gen(function* () {
        if (!(yield* Effect.isSuccess(store.lock(listed.id)))) return;
        const run = yield* store.getRecord(listed.id);
        if (run?.pendingStarts) yield* startPendingRuns(graph, run, source);
      }).pipe(Effect.scoped, warn(listed.id))
    );
  });
