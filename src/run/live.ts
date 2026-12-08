import { Context, Effect, Option, Schema, Struct } from 'effect';
import type { Rpc } from 'effect/rpc';
import type { Graph } from '../folder.ts';
import { startPolicyWatch } from './policy.ts';
import { readTotal, readTotalTail, type Total, writeTotal } from './totals.ts';
import { findMismatch, type Watch } from '../result.ts';
import { FreezeDrafts, sent } from '../requests.ts';
import { readLockedRun, startTraceWatch, Store, type StoreError } from '../store.ts';
import { Subjects } from '../subjects.ts';
import { formatCause } from '../read.ts';
import { type Run, type RunRecord } from '../record.ts';
import { SessionStop } from '../schemas.ts';
import { makeInfraError } from '../exec.ts';
import { runHook, readHooks, runSessionHooks } from './events.ts';
import { isRunDone } from '../workflow.ts';
import { findRunInstance } from './served.ts';
import { makeRunView } from '../engine.ts';
import { EngineProposal } from '../proposal.ts';

const askHooks = (graph: Graph, id: string, services: Context.Context<Subjects>) =>
  Effect.gen(function* () {
    const run = yield* (yield* Store).get(id);
    const result = run ? yield* Effect.provide(runSessionHooks(graph, run, {}), services) : undefined;
    if (result?.wait !== undefined) return yield* new SessionStop({ reason: 'budget', detail: result.wait });
    if (result?.call)
      return yield* new SessionStop({ reason: result.call.reason ?? 'stalled', detail: result.call.input.why });
    return result?.watches ?? {};
  });

const isPassing = (w: Watch, value: Record<string, unknown>) => findMismatch(w.pass, value) === undefined;

type Watched = Map<string, { watch: Watch; total: Total; passing: boolean }>;
const watched = new Map<string, Watched>();
const failed = new Set<string>();

const readRunView = <R extends RunRecord>(graph: Graph, run: R) =>
  Effect.flatMap(findRunInstance(graph, run.id), served => makeRunView(served, run));

export const runDraftHooks = (
  graph: Graph,
  run: Run,
  facts: Omit<Rpc.Payload<typeof FreezeDrafts>, 'run' | 'frozen' | 'position'> = {}
) =>
  Effect.gen(function* () {
    const view = yield* readRunView(graph, run);
    const hooks = (yield* readHooks(graph)).flatMap(h => (h.drafts ? [{ ...h, drafts: h.drafts }] : []));
    const taken = new Map<(typeof hooks)[number], readonly unknown[]>();
    const freeze = (hook: (typeof hooks)[number], input: Rpc.Payload<typeof FreezeDrafts>) =>
      runHook(hook, run, FreezeDrafts.successSchema, hook.drafts, [], input).pipe(
        Effect.mapError(e => makeInfraError(`drafts of plugin ${hook.plugin}: ${formatCause(e)}`))
      );
    const listFrozen = () => hooks.flatMap(h => (taken.get(h) ?? []).map(draft => ({ plugin: h.plugin, draft })));
    for (const hook of hooks.filter(h => h.plugin !== run.subject.plugin)) {
      const { drafts, verdict, plan } = yield* freeze(hook, { run: view, ...Struct.pick(facts, ['ensure', 'aside']) });
      if (verdict || plan)
        return yield* makeInfraError(`drafts of plugin ${hook.plugin}: only the subject's plugin gives a verdict`);
      taken.set(hook, drafts);
    }
    const at = hooks.findIndex(h => h.plugin === run.subject.plugin);
    const owner = hooks[at];
    const position = hooks.slice(0, at).flatMap(h => taken.get(h) ?? []).length;
    const own = owner && (yield* freeze(owner, { ...facts, run: view, frozen: listFrozen(), position }));
    if (!owner || !own?.verdict || !own.plan)
      return yield* makeInfraError(`drafts of plugin ${run.subject.plugin}: no verdict or plan`);
    taken.set(owner, own.drafts);
    return { drafts: listFrozen(), verdict: own.verdict, plan: own.plan };
  });

export const runWorkflowControls = (graph: Graph, run: RunRecord) =>
  Effect.gen(function* () {
    const hook = (yield* readHooks(graph)).find(hook => hook.plugin === 'workflow' && hook.drafts);
    if (!hook?.drafts) return yield* makeInfraError('the workflow plugin has no draft handler');
    const { drafts, verdict, plan } = yield* runHook(hook, run, FreezeDrafts.successSchema, hook.drafts, [], {
      run: yield* readRunView(graph, run),
    }).pipe(Effect.mapError(error => makeInfraError(`workflow drafts: ${formatCause(error)}`)));
    if (verdict || plan) return yield* makeInfraError('plain workflow controls cannot supply a source verdict or plan');
    return yield* Effect.forEach(drafts, draft =>
      Schema.decodeUnknownEffect(EngineProposal, { onExcessProperty: 'error' })(draft).pipe(
        Effect.mapError(error => makeInfraError(`workflow drafts: ${formatCause(error)}`)),
        Effect.flatMap(control =>
          control.kind === 'ask' || control.kind === 'back'
            ? Effect.succeed(control)
            : makeInfraError(`plain workflow controls do not support ${control.kind}`)
        )
      )
    );
  });

export const runStatusHooks = (
  graph: Graph,
  run: RunRecord,
  from?: { status: Run['status']; step: string },
  only?: string
): Effect.Effect<boolean, StoreError, Store> =>
  Effect.gen(function* () {
    const runDir = (yield* Store).getRunDir(run.id);
    const input = { run: yield* readRunView(graph, run), ...(from && { from }) };
    const held: Watched = watched.get(runDir) ?? new Map();
    let sourceDelivered = !isRunDone(run) || (!run.pendingReplies?.length && !run.pendingStatus) || !run.subject;
    watched.set(runDir, held);
    if (only === undefined) failed.delete(runDir);
    for (const hook of yield* readHooks(graph)) {
      if (!hook.status || (only !== undefined && hook.plugin !== only)) continue;
      const answer = yield* runHook(
        hook,
        run,
        sent['status.changed'].request.successSchema,
        hook.status,
        [],
        input
      ).pipe(
        Effect.map(result => ({ result })),
        Effect.catch(e => {
          failed.add(runDir);
          return Effect.as(Effect.logWarning(`status hook of plugin ${hook.plugin} for run ${run.id}`, e), {});
        })
      );
      if (!('result' in answer)) continue;
      if (hook.plugin === run.subject?.plugin) sourceDelivered = true;
      const watch = answer.result?.watch;
      if (!watch) held.delete(hook.plugin);
      else {
        const total = yield* readTotal(runDir, watch.measures);
        held.set(hook.plugin, { watch, total, passing: isPassing(watch, total.value) });
      }
    }
    if (held.size === 0) return sourceDelivered && !failed.has(runDir);
    const context = yield* Effect.context<Store>();
    startTraceWatch(runDir, () =>
      foldWatches(graph, run.id, held).pipe(
        Effect.provide(context),
        Effect.catch(e => Effect.logWarning(`watches of run ${run.id}`, e))
      )
    );
    return sourceDelivered && !failed.has(runDir);
  });

export const runUnaskedStatusHooks = (graph: Graph, runs: readonly Run[]) =>
  Effect.flatMap(Store, store => {
    const isUnasked = (r: Run) =>
      !r.checkRequest &&
      !!graph.workflows[r.workflow] &&
      (failed.has(store.getRunDir(r.id)) ||
        (isRunDone(r) && (!!r.pendingReplies?.length || !!r.pendingStatus)) ||
        (!isRunDone(r) && !watched.has(store.getRunDir(r.id))));
    return Effect.forEach(runs.filter(isUnasked), listed =>
      Effect.flatMap(store.get(listed.id), r =>
        !r || !isUnasked(r)
          ? Effect.void
          : isRunDone(r) && (r.pendingReplies?.length || r.pendingStatus)
            ? Effect.scoped(
                Effect.flatMap(readLockedRun(r.id), locked =>
                  locked && isRunDone(locked) && (locked.pendingReplies?.length || locked.pendingStatus)
                    ? Effect.flatMap(runStatusHooks(graph, locked, { status: locked.status, step: locked.step }), ok =>
                        ok ? store.put(Struct.omit(locked, ['pendingReplies', 'pendingStatus'])) : Effect.void
                      )
                    : Effect.void
                )
              )
            : runStatusHooks(graph, r, { status: r.status, step: r.step })
      )
    );
  });

const foldWatches = (graph: Graph, id: string, held: Watched) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const runDir = store.getRunDir(id);
    for (const [plugin, w] of held) {
      w.total = yield* readTotalTail(runDir, w.total);
      if (isPassing(w.watch, w.total.value) === w.passing) continue;
      w.passing = !w.passing;
      yield* writeTotal(runDir, w.total);
      const run = yield* store.getRecord(id);
      if (run) yield* runStatusHooks(graph, run, { status: run.status, step: run.step }, plugin);
    }
  });

export const startSessionWatch = (graph: Graph, id: string) =>
  Effect.gen(function* () {
    const policy = yield* startPolicyWatch(id);
    const runDir = (yield* Store).getRunDir(id);
    const subjects = yield* Effect.serviceOption(Subjects);
    if (Option.isNone(subjects)) return policy;
    const services = Context.make(Subjects, subjects.value);
    const watches = yield* askHooks(graph, id, services);
    const watched = yield* Effect.forEach(Object.values(watches), w =>
      Effect.map(readTotal(runDir, w.measures), total => ({ ...w, total, passing: isPassing(w, total.value) }))
    );
    const check = Effect.forEach(watched, w =>
      Effect.gen(function* () {
        w.total = yield* readTotalTail(runDir, w.total);
        if (isPassing(w, w.total.value) === w.passing) return;
        w.passing = !w.passing;
        yield* writeTotal(runDir, w.total);
        yield* askHooks(graph, id, services);
      })
    );
    yield* policy.admit;
    return { ...policy, check: Effect.andThen(check, policy.check) };
  });
