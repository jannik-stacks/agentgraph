import { Context, Effect, Option } from 'effect';
import type { Graph } from '../folder.ts';
import { readTotal, readTotalTail, writeTotal } from './totals.ts';
import { findMismatch, type Watch } from '../result.ts';
import { Store } from '../store.ts';
import { Tracker } from '../tracker.ts';
import { Subjects } from '../subjects.ts';
import { SessionStop, type StoreError } from '../types.ts';
import { runSessionHooks } from './events.ts';

const askHooks = (graph: Graph, id: string, services: Context.Context<Tracker | Subjects>) =>
  Effect.gen(function* () {
    const run = yield* (yield* Store).get(id);
    const result = run ? yield* Effect.provide(runSessionHooks(graph, run, {}), services) : undefined;
    if (result?.call) return yield* new SessionStop({ reason: 'budget', detail: result.call.input.why });
    return result?.watches ?? {};
  });

type Live<A> = Effect.Effect<A, SessionStop | StoreError, Store>;

export const startSessionWatch = (graph: Graph, id: string): Live<Live<unknown>> =>
  Effect.gen(function* () {
    const runDir = (yield* Store).getRunDir(id);
    const tracker = yield* Effect.serviceOption(Tracker);
    const subjects = yield* Effect.serviceOption(Subjects);
    if (Option.isNone(tracker) || Option.isNone(subjects)) return Effect.void;
    const services = Context.make(Tracker, tracker.value).pipe(Context.add(Subjects, subjects.value));
    const watches = yield* askHooks(graph, id, services);
    const isPassing = (w: Watch, value: Record<string, unknown>) => findMismatch(w.pass, value) === undefined;
    const watched = yield* Effect.forEach(Object.values(watches), w =>
      Effect.map(readTotal(runDir, w.measures), total => ({ ...w, total, passing: isPassing(w, total.value) }))
    );
    return Effect.forEach(watched, w =>
      Effect.gen(function* () {
        w.total = yield* readTotalTail(runDir, w.total);
        if (isPassing(w, w.total.value) === w.passing) return;
        w.passing = !w.passing;
        yield* writeTotal(runDir, w.total);
        yield* askHooks(graph, id, services);
      })
    );
  });
