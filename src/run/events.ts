import { Effect, Option, Schema, Stream } from 'effect';
import { type Issue, type Event, Move } from '../event.ts';
import { type EventHook, type HookContext, Patch, type SessionHook, SessionResult, readPluginHost } from '../plugin.ts';
import { OptionalText, type Proposal } from '../proposal.ts';
import { PluginMetadata, makeContinuedMeta } from '../meta.ts';
import { type Prices, getListPriceUsd, readPrices, readPricesPath } from '../prices.ts';
import { getSha } from '../hash.ts';
import type { Graph } from '../folder.ts';
import { type Workflow, formatTemplate, isRunDone, isQuiet, isMoveKind, getStepReturns } from '../workflow.ts';
import {
  findTriggerCalls,
  getEventOutcome,
  isCommand,
  isParked,
  makeCallEvent,
  makeEventWithCall,
  mergeOutcomes,
  pickEventMove,
  pickVerbTarget,
} from '../verbs.ts';
import { type IssueWithPull, getEvents } from '../context.ts';
import { Tracker, findBranchPull } from '../tracker.ts';
import { Store } from '../store.ts';
import { getRunSpend } from '../trace.ts';
import { formatCause, type Run, type StoreError, type Trace, type TrackerError } from '../types.ts';

export const isInScope = (graph: Graph, issue?: Issue) =>
  graph.milestone === undefined || issue?.milestone === graph.milestone;

export const findTriggerColumns = (graph: Graph) => {
  const asked = Object.values(graph.workflows).flatMap(w =>
    Object.entries(w.on)
      .map(([key, settings]) => graph.registry.triggers[key]?.columns?.(settings))
      .filter(columns => columns !== undefined)
  );
  return asked.length ? asked.flat() : undefined;
};

export const makeColumnTrust = (graph: Graph) => {
  const named = new Set(findTriggerColumns(graph));
  return (m: Event): Event => (m.column && named.has(m.column.project) ? { ...m, trusted: true } : m);
};

export const formatRunBranch = (
  w: Pick<Workflow, 'branch'> | undefined,
  run: Pick<Run, 'issue' | 'checkout'>,
  issues: Issue[] = []
) =>
  run.checkout?.branch ??
  (w?.branch === undefined
    ? undefined
    : formatTemplate(w.branch, issues.find(t => t.number === run.issue) ?? { number: run.issue }));

export const readNewestBranch = <B extends string | undefined>(
  issue: number,
  keep: (r: Run) => boolean,
  named: (r?: Run) => B
) =>
  Effect.gen(function* () {
    const run = (yield* (yield* Store).list({ issue }))
      .filter(keep)
      .toSorted((a, b) => a.started.localeCompare(b.started))
      .at(-1);
    const branch = named(run);
    return { run, branch, pulls: branch === undefined ? [] : yield* (yield* Tracker).issues({ branch }) };
  });

export const readEarlierBranch = (w: Workflow, run: Run, named: string) =>
  Effect.map(
    readNewestBranch(
      run.issue,
      r => r.workflow === w.name && r.id !== run.id && r.started < run.started && !!r.checkout?.branch,
      before => before?.checkout?.branch ?? named
    ),
    ({ run: before, branch, pulls }) => ({ before, branch, pull: findBranchPull(pulls, branch) })
  );

const readWorkedPull = (graph: Graph, issue: Issue) => {
  const named = (r?: Run) => r && formatRunBranch(graph.workflows[r.workflow], r, [issue]);
  return Effect.map(
    readNewestBranch(issue.number, r => named(r) !== undefined, named),
    ({ branch, pulls }) => findBranchPull(pulls, branch)?.number
  );
};

export const findCallEvents = (trace: readonly Trace[], origin?: string) =>
  trace
    .flatMap(t => ('call' in t && (!origin || t.call.source.origin === origin) ? [makeCallEvent(t.call)] : []))
    .toSorted((a, b) => Number(a.source === 'run') - Number(b.source === 'run'));

export const readIssueWithPull = (
  w: Workflow,
  run: Run,
  graph: Graph
): Effect.Effect<IssueWithPull, TrackerError | StoreError, Tracker | Store> =>
  Effect.gen(function* () {
    const tracker = yield* Tracker;
    const issue = yield* tracker.issue(run.issue);
    const pull = issue.pull
      ? undefined
      : w.branch === undefined
        ? (run.replyTo?.find(s => s.issue !== run.issue)?.issue ??
          (w.on.feedback ? yield* readWorkedPull(graph, issue) : undefined))
        : yield* Effect.map(
            tracker.issues(isRunDone(run) ? {} : { state: 'open' }),
            issues => findBranchPull(issues, formatRunBranch(w, run, issues))?.number
          );
    const typed = findCallEvents(yield* Stream.runCollect((yield* Store).read(run.id)), 'cli');
    const review = pull !== undefined ? yield* tracker.issue(pull) : undefined;
    const add = (t: Issue & { events: Event[] }) => ({
      ...t,
      events: [
        ...t.events.map(m => makeEventWithCall(graph, m)),
        ...typed.filter(m => (m.issue === review?.number) === (t === review)),
      ],
    });
    return { issue: add(issue), ...(review && { pull: add(review) }) };
  });

export const getEventKey = (m: Event) =>
  getSha(
    JSON.stringify([
      m.issue,
      m.id,
      m.kind,
      m.comment?.body,
      m.comment?.edited,
      m.label,
      m.reviewer,
      m.column?.name,
      m.commit?.title,
      m.check?.conclusion,
    ])
  );

export const writeReceivedEvents = (
  run: Pick<Run, 'id' | 'step'>,
  events: readonly Event[],
  since?: string,
  trace?: readonly Trace[]
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const lines = trace ?? (yield* Stream.runCollect(store.read(run.id)));
    const known = new Set(lines.flatMap(t => ('event' in t ? [getEventKey(t.event)] : [])));
    const received = new Map(events.filter(m => m.source === undefined).map(m => [getEventKey(m), m]));
    const at = new Date().toISOString();
    const added: Trace[] = [
      ...(lines.some(t => 'inputs' in t) ? [] : [{ at, step: run.step, inputs: { since: since ?? at } }]),
      ...[...received].flatMap(([key, event]) => (known.has(key) ? [] : [{ at, step: run.step, event }])),
    ];
    if (added.length) yield* store.trace(run.id, ...added);
  });

export const pickNewest = (...times: (string | undefined)[]) =>
  times
    .filter(t => t !== undefined)
    .toSorted()
    .at(-1);

export const readContinuedRun = (run: Run, events: Event[]) =>
  Effect.gen(function* () {
    if (!events.some(event => event.source === 'cli')) return run;
    const lines = yield* Stream.runCollect((yield* Store).read(run.id));
    const accepted = lines
      .flatMap(line =>
        'call' in line && line.meta && events.some(event => event.source === 'cli' && event.id === line.call.id)
          ? [{ meta: line.meta, at: line.call.at }]
          : []
      )
      .toSorted((a, b) => a.at.localeCompare(b.at))
      .at(-1);
    return accepted ? { ...run, meta: makeContinuedMeta(run.meta, accepted.meta, accepted.at) } : run;
  });

export const findRouter = (graph: Graph) =>
  Object.values(graph.workflows).find(
    w => w.on.issue_comment && w.steps.some(s => getStepReturns(s, graph.agents).includes('tell'))
  );

export const isDeliveredTo = (graph: Graph, name: string, m: Pick<Event, 'kind'>) =>
  m.kind !== 'comment' || !findRouter(graph) || !!graph.workflows[name]?.on.issue_comment;

export const pickEventOutcome = (
  graph: Graph,
  w: Workflow,
  run: Run,
  o: { runs: Run[]; hooked?: Map<string, Move>; held?: string; cleared?: string },
  m: Event,
  lined: Event[]
) => {
  const tell = m.source === 'run';
  const delivered = { ...m, issue: run.issue };
  const target = pickVerbTarget(graph, o.runs, delivered, findRouter(graph)?.name, tell ? run : undefined);
  const outcome =
    tell || (isParked(run) && isQuiet(w)) || isDeliveredTo(graph, w.name, m) || isCommand(m)
      ? (getEventOutcome(w, run, delivered, lined, target, o.hooked?.get(m.id), findTriggerCalls(graph, w, m)) ??
        (m.id === o.cleared ? { kind: 'answer', text: '' } : undefined))
      : undefined;
  return outcome && (outcome.kind === 'stop' || o.held === undefined || m.at < o.held) ? outcome : undefined;
};

const readHooks = (graph: Graph) =>
  Effect.gen(function* () {
    const tracker = yield* Tracker;
    const host = yield* Effect.orDie(readPluginHost(graph.registry.env));
    const runPromise = Effect.runPromiseWith(yield* Effect.context<Tracker | Store>());
    const write = (run: Run, issue: number, proposal: Proposal) =>
      Effect.gen(function* () {
        const applied = yield* tracker.apply(issue, proposal);
        yield* (yield* Store).trace(run.id, { at: new Date().toISOString(), step: run.step, applied });
        return applied;
      }).pipe(
        Effect.tapErrorTag('TrackerError', e => Effect.logWarning(`${proposal.kind} for run ${run.id}`, e)),
        Effect.catchTag('TrackerError', e => Effect.succeed({ proposal, ok: false, reason: e.message }))
      );
    return graph.registry.hooks.map(hook => ({
      ...hook,
      context: (run: Run): HookContext<unknown> => ({
        ...hook.context(host),
        repo: graph.repo,
        tracker: { searchIssues: (...args) => runPromise(tracker.searchIssues(...args)) },
        meta: { read: () => run.meta?.[hook.plugin] },
        write: (issue, proposal) => runPromise(write(run, issue, proposal)),
      }),
    }));
  });

export const readRunSpend = (id: string) =>
  Effect.flatMap(Store, store =>
    Effect.zipWith(
      Stream.runCollect(Stream.filter(store.read(id), line => 'session' in line || 'hook' in line)),
      store.readChecks(id),
      (sessions, checks) => getRunSpend([...sessions, ...checks])
    )
  );

const callHook = <A>(
  hook: { context: (run: Run) => HookContext<unknown> },
  run: Run,
  result: Schema.Codec<A, unknown>,
  call: (context: HookContext<unknown>, signal: AbortSignal) => unknown
) =>
  Effect.tryPromise({ try: async signal => call(hook.context(run), signal), catch: e => e }).pipe(
    Effect.timeout('30 seconds'),
    Effect.flatMap(Schema.decodeUnknownEffect(result, { onExcessProperty: 'error' }))
  );

const applyPatch = (plugin: string, run: Run, patch: Patch | undefined) =>
  patch?.meta === undefined
    ? Effect.succeed(run)
    : Effect.map(Schema.decodeUnknownEffect(PluginMetadata)({ ...run.meta, [plugin]: patch.meta }), meta => ({
        ...run,
        meta,
      }));

const EventHookResult = Schema.UndefinedOr(
  Schema.Union([
    Move,
    Schema.Struct({
      move: Move,
      why: OptionalText,
      usd: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
    }),
  ])
);

export const runHooks = <K extends 'status' | 'delivery' | 'end'>(
  graph: Graph,
  run: Run,
  key: K,
  input: Omit<Parameters<NonNullable<Graph['registry']['hooks'][number][K]>>[0], 'run'>
) =>
  Effect.gen(function* () {
    let current = run;
    for (const hook of yield* readHooks(graph)) {
      const call = hook[key] as ((input: unknown, context: HookContext<unknown>) => unknown) | undefined;
      if (!call) continue;
      current = yield* callHook(hook, current, Schema.UndefinedOr(Patch), c => call({ ...input, run: run.id }, c)).pipe(
        Effect.flatMap(patch => applyPatch(hook.plugin, current, patch)),
        Effect.catch(e =>
          Effect.as(Effect.logWarning(`${key} hook of plugin ${hook.plugin} for run ${run.id}`, e), current)
        )
      );
    }
    return current;
  });

export const runSessionHooks = (graph: Graph, run: Run, input: Pick<Parameters<SessionHook>[0], 'issue' | 'stop'>) =>
  Effect.gen(function* () {
    const { minutes: _minutes, costNote: _costNote, ...rest } = run;
    const asked = { ...input, spend: yield* readRunSpend(run.id), minutes: graph.limits.minutes, run };
    let current: Run = rest;
    let wait: { why: string; origin: string } | undefined;
    for (const hook of yield* readHooks(graph)) {
      if (!hook.session) continue;
      const { patch, run: next } = yield* callHook(hook, current, SessionResult, c => hook.session!(asked, c)).pipe(
        Effect.flatMap(patch => Effect.map(applyPatch(hook.plugin, current, patch), run => ({ patch, run }))),
        Effect.catch(e => {
          const why = `the ${hook.plugin} plugin failed: ${formatCause(e)}`;
          const failed: typeof SessionResult.Type = { call: { verb: 'wait', input: { why } } };
          return Effect.succeed({ patch: failed, run: current });
        })
      );
      current = {
        ...next,
        ...(patch?.minutes !== undefined && { minutes: Math.min(patch.minutes, current.minutes ?? Infinity) }),
        ...(patch?.costNote !== undefined && { costNote: patch.costNote }),
      };
      if (patch?.call) wait = { ...patch.call.input, origin: hook.plugin };
    }
    return { run: current, wait };
  });

export const readHookMoves = (
  graph: Graph,
  w: Workflow,
  run: Run,
  events: readonly Event[],
  trace?: readonly Trace[]
) =>
  Effect.gen(function* () {
    const hooked = new Map<string, Move>();
    const delivered = events
      .filter(m => m.trusted && !m.bot && m.source !== 'run' && isDeliveredTo(graph, w.name, m))
      .toSorted((a, b) => a.at.localeCompare(b.at));
    const hookable = delivered.filter(m => isMoveKind(m.kind) && !isCommand(m));
    if (run.waiting && 'why' in run.waiting) {
      const newest = delivered.at(-1);
      const issue = newest && (yield* Effect.option((yield* Tracker).issue(run.issue)));
      if (!issue || Option.isNone(issue)) return { hooked };
      const asked = yield* runSessionHooks(graph, run, { issue: issue.value });
      return asked.wait ? { hooked } : { hooked, cleared: newest.id };
    }
    if (hookable.length === 0) return { hooked };
    const hooks = (yield* readHooks(graph)).filter(hook => hook.event);
    if (hooks.length === 0) return { hooked };
    const store = yield* Store;
    const lines = (trace ?? (yield* Stream.runCollect(store.read(run.id)))).flatMap(t => ('hook' in t ? [t.hook] : []));
    const pricesPath = yield* readPricesPath.pipe(Effect.orDie);
    let prices: Prices | undefined;
    const priceUsd: Parameters<EventHook>[1]['priceUsd'] = (model, tokens) =>
      getListPriceUsd((prices ??= readPrices(pricesPath)), [model], {
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        ...tokens,
      });
    let issue: Issue | undefined;
    for (const m of hookable) {
      let last: Move | undefined;
      for (const hook of hooks) {
        const line =
          lines.find(l => l.event === m.id && l.plugin === hook.plugin) ??
          (yield* Effect.gen(function* () {
            const { number, labels, author } = (issue ??= yield* (yield* Tracker).issue(run.issue));
            const move = pickEventMove(w, run, m, last);
            const result = yield* callHook(hook, run, EventHookResult, (context, signal) =>
              hook.event!(
                {
                  event: m,
                  issue: { number, labels, author },
                  run: { id: run.id, workflow: run.workflow, step: run.step, status: run.status },
                  ...(move && { move }),
                },
                { ...context, signal, priceUsd }
              )
            );
            const line = {
              event: m.id,
              plugin: hook.plugin,
              ...(typeof result === 'string' ? { move: result } : result),
            };
            yield* store.trace(run.id, { at: new Date().toISOString(), step: run.step, hook: line });
            return line;
          }).pipe(
            Effect.catch(cause =>
              Effect.as(Effect.logWarning(`event hook ${hook.plugin} for run ${run.id}`, cause), undefined)
            )
          ));
        if (!line) return { hooked, held: m.at };
        if (line.move && last !== 'stop' && pickEventMove(w, run, m, line.move) === line.move) last = line.move;
      }
      if (last) hooked.set(m.id, last);
    }
    return { hooked };
  });

export const readEventOutcome = (graph: Graph, w: Workflow, run: Run, t: IssueWithPull) =>
  Effect.gen(function* () {
    if (isQuiet(w)) return undefined;
    const trace = yield* Stream.runCollect((yield* Store).read(run.id));
    const runs = yield* Effect.flatMap(Store, s => s.list({ issue: run.issue }));
    const since = run.eventCursor ?? run.started;
    const events = getEvents(t).filter(m => m.at > since);
    const moves = yield* readHookMoves(graph, w, run, events, trace);
    const fresh = [...events, ...findCallEvents(trace, 'run').filter(m => m.at > since)];
    const take = (m: Event) => pickEventOutcome(graph, w, run, { runs, ...moves }, m, fresh);
    const taken = fresh.filter(m => take(m));
    const outcome = mergeOutcomes(taken.map(m => take(m)!));
    return outcome && { outcome, at: pickNewest(...taken.map(m => m.at))!, events: taken };
  });

export const isRetro = (graph: Graph, r: Pick<Run, 'workflow'>) => !!graph.workflows[r.workflow]?.on.feedback;

const settledLookbackMs = 86_400_000;

export const findSettledRuns = (graph: Graph, w: Pick<Workflow, 'name' | 'on'>, all: Run[]) => {
  const router = findRouter(graph)?.name;
  return all.filter(r => {
    const since = pickNewest(...all.filter(o => o.issue === r.issue && o.workflow === w.name).map(o => o.started));
    return (
      !!graph.workflows[r.workflow] &&
      !isRetro(graph, r) &&
      r.workflow !== router &&
      isRunDone(r) &&
      (!r.restarted || !!w.on.feedback?.restarts) &&
      r.ended !== undefined &&
      r.ended > (since ?? '') &&
      Date.parse(r.ended) > Date.now() - settledLookbackMs
    );
  });
};
