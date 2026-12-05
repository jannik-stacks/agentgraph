import { Effect } from "effect";
import { type Graph } from "../folder.ts";
import { type VerbCall } from "../event.ts";
import { readLockedRun, Store } from "../store.ts";
import { begin, isRunDone } from "../workflow.ts";
import { findCommandRefusal } from "../verbs.ts";
import { queueVerbCall, startRun } from "./start.ts";
import { writeReceivedEvents } from "./events.ts";
import { runStatusHooks } from "./live.ts";
import { isOnSubject, type Run, TrackerError } from "../types.ts";

const refuse = (why: string, busy?: true) =>
  new TrackerError({ message: why, ...(busy && { busy }) });

const startPendingRuns = (graph: Graph, run: Run, source: VerbCall["source"]) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const runs = yield* store.list({ subject: run.subject });
    const text = `Run ${run.id} of ${run.workflow} was archived. It ended ${run.status}${run.reason ? `: ${run.reason}` : ""}.`;
    const pending = yield* Effect.filter(run.pendingStarts ?? [], (name) =>
      Effect.gen(function* () {
        const w = graph.workflows[name];
        const id = `${name}-${run.id}-${run.archived!.replace(/\D/g, "")}`;
        if (!w?.on.archived || (yield* store.getRecord(id))) return false;
        if (runs.some((r) => r.workflow === name && !isRunDone(r))) return true;
        const child = begin(w, {
          id,
          subject: run.subject,
          started: new Date().toISOString(),
        });
        const call = {
          id: `${id}-start`,
          verb: "start",
          workflow: name,
          input: { text },
          at: child.started,
          source,
        };
        const ready = (r: Run) =>
          Effect.as(
            Effect.andThen(
              writeReceivedEvents(r, [], r.started),
              Effect.andThen(runStatusHooks(graph, r), queueVerbCall(r, call)),
            ),
            r,
          );
        return (
          !(yield* startRun(child, ready)) && !(yield* store.getRecord(id))
        );
      }),
    );
    const { pendingStarts: _pendingStarts, ...kept } = run;
    const next = pending.length ? { ...kept, pendingStarts: pending } : kept;
    if (pending.length !== (run.pendingStarts?.length ?? 0))
      yield* store.put(next);
    return next;
  });

export const writeArchive = (
  graph: Graph,
  call: VerbCall,
  id = call.run ?? "",
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    if (!(yield* Effect.isSuccess(store.lock(id))))
      return yield* refuse(`run ${id} is busy`, true);
    const run = yield* store.get(id);
    if (!run || !isOnSubject(run)) return yield* refuse(`no run ${id}`);
    const refused = findCommandRefusal(graph, call.source.actor, call.verb);
    if (refused) return yield* refuse(refused);
    const { archived, pendingStarts: _pendingStarts, ...kept } = run;
    if (call.verb === "unarchive" && archived !== undefined)
      yield* store.put(kept);
    if (call.verb === "unarchive") return [kept];
    if (archived !== undefined)
      return [yield* startPendingRuns(graph, run, call.source)];
    if (!isRunDone(run))
      return yield* refuse(
        `run ${id} is ${run.status}; only an ended run can be archived`,
      );
    const allowed = Object.values(graph.workflows).filter(
      (w) =>
        w.on.archived !== undefined &&
        !findCommandRefusal(graph, call.source.actor, w.name),
    );
    const next = {
      ...run,
      archived: call.at,
      ...(allowed.length && { pendingStarts: allowed.map((w) => w.name) }),
    };
    yield* store.put(next);
    return [yield* startPendingRuns(graph, next, call.source)];
  }).pipe(Effect.scoped);

export const startArchivedRuns = (graph: Graph, runs: readonly Run[]) =>
  Effect.gen(function* () {
    const owing = runs.filter((r) => r.pendingStarts);
    const source = { origin: "engine", actor: "engine", trusted: true };
    const start = (r: Run | undefined) =>
      r?.pendingStarts ? startPendingRuns(graph, r, source) : Effect.void;
    const warn = (id: string) =>
      Effect.catch((e: unknown) =>
        Effect.logWarning(`archived starts for run ${id}`, e),
      );
    yield* Effect.forEach(owing, (r) =>
      Effect.flatMap(readLockedRun(r.id), start).pipe(
        Effect.scoped,
        warn(r.id),
      ),
    );
  });
