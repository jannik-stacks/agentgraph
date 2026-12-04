import { Effect, Option, Schema, Stream } from 'effect';
import { type Issue, type Event, isRunOn, isSameSubject, readIssueNumber } from '../event.ts';
import { type HookContext, Patch, type SessionHook, readPluginHost } from '../plugin.ts';
import { SessionResult } from '../requests.ts';
import type { Proposal } from '../proposal.ts';
import { PluginMetadata, makeContinuedMeta } from '../meta.ts';
import { getSha } from '../hash.ts';
import type { Graph } from '../folder.ts';
import { type Workflow, isRunDone, isQuiet, getStepReturns, isHumanWaitStep } from '../workflow.ts';
import {
  getEventOutcome,
  isCommand,
  isParked,
  isRemark,
  makeCallEvent,
  makeEventWithCall,
  mergeOutcomes,
  pickVerbTarget,
} from '../verbs.ts';
import { type IssueWithPull, getEvents } from '../context.ts';
import { findSubjects, readSubject, Subjects, writeSubject } from '../subjects.ts';
import { Store } from '../store.ts';
import { type KeyLocation, readClaim, readKey } from '../keys.ts';
import { makeDispatch } from '../dispatch.ts';
import { spendMeasures, type Watch } from '../result.ts';
import { readTotal } from './totals.ts';
import { findRunPull, formatRunBranch } from './pull/branch.ts';
import { formatCause, type Run, type StoreError, type Trace, type TrackerError } from '../types.ts';

export const pickTriggerSettings = (graph: Pick<Graph, 'workflows'>) =>
  Object.fromEntries(Object.values(graph.workflows).map(w => [w.name, w.on]));

export const findCallEvents = (trace: readonly Trace[], run?: boolean) =>
  trace
    .flatMap(t =>
      'call' in t && (run === undefined || run === (t.call.source.origin === 'run')) ? [makeCallEvent(t.call)] : []
    )
    .toSorted((a, b) => Number(a.source === 'run') - Number(b.source === 'run'));

const callWaiters = new Map<string, Set<() => void>>();

export const runCallWaiters = (runDir: string) => callWaiters.get(runDir)?.forEach(wake => wake());

export const waitForCall = (runDir: string) =>
  Effect.callback<void>(resume => {
    const waiters = callWaiters.get(runDir) ?? new Set();
    const wake = () => resume(Effect.void);
    callWaiters.set(runDir, waiters.add(wake));
    return Effect.sync(() => waiters.delete(wake) && !waiters.size && callWaiters.delete(runDir));
  });

export const readIssueWithPull = (
  w: Workflow,
  run: Run,
  graph: Graph
): Effect.Effect<IssueWithPull, TrackerError | StoreError, Store | Subjects> =>
  Effect.gen(function* () {
    const n = readIssueNumber(run.subject);
    const issue = yield* readSubject(run.subject);
    const pull = issue.pull
      ? undefined
      : w.branch === undefined
        ? run.replyTo?.find(s => s.issue !== n)?.issue
        : yield* Effect.map(
            findSubjects(isRunDone(run) ? {} : { state: 'open' }),
            issues => findRunPull(w, run, issues)?.number
          );
    const typed = findCallEvents(yield* Stream.runCollect((yield* Store).read(run.id)), false);
    const review = pull !== undefined ? yield* readSubject(pull) : undefined;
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
      m.field?.value,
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

export const pickNewest = (...times: (string | undefined)[]) => times.toSorted().findLast(t => t !== undefined);

export const readContinuedRun = (run: Run, events: Event[]) =>
  Effect.gen(function* () {
    const typed = events.filter(event => event.source !== undefined && event.source !== 'run');
    if (!typed.length) return run;
    const lines = yield* Stream.runCollect((yield* Store).read(run.id));
    const accepted = lines
      .flatMap(line =>
        'call' in line && line.meta && typed.some(event => event.id === line.call.id)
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

export const formatEventKey = (issue: number, m: { readonly id?: string | undefined }) => `${issue}:${m.id}`;

export const getReplyKey = (id: string, key?: string, kind = 'answer') => getSha(JSON.stringify([id, key, kind]));

const readHandled = (trace: readonly Trace[]) => new Set(trace.flatMap(t => ('handled' in t ? t.handled.events : [])));

export const findUntakenCalls = (trace: readonly Trace[], handled = readHandled(trace)) =>
  findCallEvents(trace).filter(m => !handled.has(m.id));
const readOwned = (trace: readonly Trace[]) => new Set(trace.flatMap(t => ('owned' in t ? t.owned.events : [])));

export const writeHandled = (run: Pick<Run, 'id' | 'step'>, events: readonly string[], why?: string) =>
  events.length === 0
    ? Effect.void
    : Effect.flatMap(Store, s =>
        s.trace(run.id, {
          at: new Date().toISOString(),
          step: run.step,
          handled: { events: [...events], ...(why !== undefined && { why }) },
        })
      );

export const writeTakenEvents = (run: Pick<Run, 'id' | 'step'>, events: readonly Event[]) =>
  writeHandled(
    run,
    events.flatMap(m => (m.source !== undefined ? [m.id] : isRemark(m) ? [formatEventKey(m.issue, m)] : []))
  );

export const writeOwned = (run: Run, trace: readonly Trace[], events: readonly Event[]) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const known = readOwned(trace);
    const answers = trace.flatMap(t =>
      'applied' in t && t.applied.ok && t.applied.proposal.kind === 'comment' && t.applied.at
        ? [{ ...t.applied.proposal, at: t.applied.at }]
        : []
    );
    const received = new Set(trace.flatMap(t => ('event' in t ? [getEventKey(t.event)] : [])));
    const unanswered = events.filter(
      m =>
        !received.has(getEventKey(m)) ||
        !answers.some(a => a.under === (m.comment?.under ?? m.comment?.id) && a.at > m.at)
    );
    let keys = [...new Set(unanswered.map(m => formatEventKey(m.issue, m)))].filter(k => !known.has(k));
    for (const o of keys.length ? yield* store.list({ subject: run.subject }) : []) {
      const other = o.id === run.id ? new Set() : readOwned(yield* Stream.runCollect(store.read(o.id)));
      keys = keys.filter(k => !other.has(k));
    }
    if (!keys.length) return trace;
    const line = { at: new Date().toISOString(), step: run.step, owned: { events: keys } };
    yield* store.trace(run.id, line);
    return [...trace, line];
  });

export const readPending = (run: Pick<Run, 'id'>, trace: readonly Trace[]) => {
  const handled = readHandled(trace);
  const landed = new Set(trace.flatMap(t => ('applied' in t && t.applied.ok ? [t.applied.operation] : [])));
  const tried = trace.flatMap(t => ('tried' in t ? [t.tried] : []));
  return [...readOwned(trace)]
    .filter(k => !handled.has(k) && !['answer', 'refuse'].some(kind => landed.has(getReplyKey(run.id, k, kind))))
    .map(key => ({ key, tries: tried.filter(t => t.events.includes(key)) }));
};

export const findAnswerer = (w: Workflow, step: string) => {
  const wait = [w.steps.find(s => s.name === step), ...w.steps].find(s => s !== undefined && isHumanWaitStep(s));
  const agents = w.steps.filter(s => 'agent' in s.does);
  const to = wait
    ? (w.steps.find(s => s.name === wait.back?.to) ?? wait)
    : (agents.find(s => s.name === step) ?? agents.at(-1));
  return to && 'agent' in to.does ? { wait, to, agent: to.does.agent } : undefined;
};

export const isAnsweredBy = (w: Workflow, r: Run, m: Pick<Event, 'at'>) =>
  !isRunDone(r) || w.steps.some(isHumanWaitStep) || m.at <= (r.ended ?? '');

export const pickOwnerRun = (graph: Graph, runs: readonly Run[], m: Event, branch?: string) => {
  const router = findRouter(graph)?.name;
  const at = m.comment?.at ?? m.at;
  const worked = runs.filter(r => {
    const w = graph.workflows[r.workflow];
    return w && r.workflow !== router && r.started < at && isAnsweredBy(w, r, { at });
  });
  const pulled =
    branch === undefined ? [] : worked.filter(r => formatRunBranch(graph.workflows[r.workflow], r) === branch);
  return (pulled.length ? pulled : worked.filter(r => isRunOn(r, m.issue)))
    .toSorted((a, b) => a.started.localeCompare(b.started) || a.id.localeCompare(b.id))
    .at(-1);
};

export const pickEventOutcome = (
  graph: Graph,
  w: Workflow,
  run: Run,
  o: { runs: Run[]; cleared: string | undefined },
  m: Event,
  lined: Event[]
) => {
  const tell = m.source === 'run';
  const delivered = { ...m, issue: readIssueNumber(run.subject) };
  const target = pickVerbTarget(graph, o.runs, delivered, findRouter(graph)?.name, tell ? run : undefined);
  return m.source !== undefined || isParked(run) || isDeliveredTo(graph, w.name, m) || isCommand(m) || isRemark(m)
    ? (getEventOutcome(graph, w, run, delivered, lined, target) ??
        (m.id === o.cleared ? { kind: 'answer', text: '' } : undefined))
    : undefined;
};

const readHooks = (graph: Graph) =>
  Effect.gen(function* () {
    const subjects = yield* Subjects;
    const host = yield* Effect.orDie(readPluginHost(graph.registry.env));
    const runPromise = Effect.runPromiseWith(yield* Effect.context<Subjects | Store>());
    const write = (run: Run, issue: number, proposal: Proposal) =>
      Effect.gen(function* () {
        const applied = yield* writeSubject(issue, proposal);
        yield* (yield* Store).trace(run.id, { at: new Date().toISOString(), step: run.step, applied });
        return applied;
      }).pipe(
        Effect.tapErrorTag('TrackerError', e => Effect.logWarning(`${proposal.kind} for run ${run.id}`, e)),
        Effect.catchTag('TrackerError', e => Effect.succeed({ proposal, ok: false, reason: e.message }))
      );
    const open = (run: Run, signal: AbortSignal, bound: readonly number[]) => (plugin: string) => ({
      ...graph.registry.contexts[plugin]!(host),
      signal,
      repo: graph.repo,
      tracker: subjects.tracker,
      meta: { read: () => run.meta?.[plugin] },
      key: readKey(graph.keys, plugin, run),
      claim: async (at: KeyLocation, name: string, key: string, step?: string) =>
        graph.registry.keys[at]?.[key]?.plugin === plugin ? readClaim(graph.keys, at, name, key, step) : undefined,
      write: async (issue: number, proposal: Proposal) =>
        [readIssueNumber(run.subject), ...bound].includes(issue)
          ? runPromise(write(run, issue, proposal))
          : { proposal, ok: false, reason: `issue ${issue} is outside this call` },
    });
    return graph.registry.hooks.map(hook => ({
      ...hook,
      context: (run: Run, signal: AbortSignal, bound: readonly number[], input: unknown) =>
        makeDispatch(graph.registry, open(run, signal, bound))(hook.plugin, {
          caller: 'engine',
          subject: run.subject,
          operation: getSha(JSON.stringify([run.id, run.step, run.tries, run.rounds, hook.plugin, input])),
        }),
    }));
  });

export const readRunSpend = (id: string) =>
  Effect.flatMap(Store, store =>
    Effect.map(readTotal(store.getRunDir(id), spendMeasures), ({ value: { usd, unpriced, input, output } }) => ({
      usd: Number(usd ?? 0),
      input: Number(input ?? 0),
      output: Number(output ?? 0),
      ...(typeof unpriced === 'string' && { unpriced }),
    }))
  );

const callHook = <A, I>(
  hook: {
    context: (run: Run, signal: AbortSignal, bound: readonly number[], input: I) => HookContext<unknown, unknown>;
  },
  run: Run,
  result: Schema.Codec<A, unknown>,
  call: (input: I, context: HookContext<unknown, unknown>) => unknown,
  bound: readonly number[],
  input: I
) =>
  Effect.tryPromise({ try: async signal => call(input, hook.context(run, signal, bound, input)), catch: e => e }).pipe(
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

export const runHooks = <K extends 'status' | 'delivery'>(
  graph: Graph,
  run: Run,
  key: K,
  input: Omit<Parameters<NonNullable<Graph['registry']['hooks'][number][K]>>[0], 'run'>
) =>
  Effect.gen(function* () {
    let current = run;
    for (const hook of yield* readHooks(graph)) {
      const call = hook[key];
      if (!call) continue;
      const bound = key === 'delivery' ? (input as { events: readonly Event[] }).events.map(m => m.issue) : [];
      current = yield* callHook(hook, current, Schema.UndefinedOr(Patch), call, bound, { ...input, run: run.id }).pipe(
        Effect.flatMap(patch => applyPatch(hook.plugin, current, patch)),
        Effect.catch(e =>
          Effect.as(Effect.logWarning(`${key} hook of plugin ${hook.plugin} for run ${run.id}`, e), current)
        )
      );
    }
    return current;
  });

type SessionFacts = Pick<Parameters<SessionHook>[0], 'labels' | 'events' | 'stop'>;

export const runSessionHooks = (graph: Graph, run: Run, input: SessionFacts) =>
  Effect.gen(function* () {
    const { minutes: _minutes, costNote: _costNote, ...rest } = run;
    const spend = yield* readRunSpend(run.id);
    const hookInput = { ...input, spend, minutes: graph.limits.minutes, run };
    let current: Run = rest;
    let call: (NonNullable<NonNullable<typeof SessionResult.Type>['call']> & { origin: string }) | undefined;
    const watches: Record<string, Watch> = {};
    for (const hook of yield* readHooks(graph)) {
      if (!hook.session) continue;
      const { patch, run: next } = yield* callHook(hook, current, SessionResult, hook.session, [], hookInput).pipe(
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
      if (patch?.call) call = { ...patch.call, origin: hook.plugin };
      if (patch?.watch) watches[hook.plugin] = patch.watch;
    }
    return { run: current, call, watches };
  });

export const readClearingEvent = (graph: Graph, w: Workflow, run: Run, events: readonly Event[]) =>
  Effect.gen(function* () {
    if (!run.waiting || !('why' in run.waiting)) return undefined;
    const newest = events
      .filter(m => m.trusted && !m.bot && m.source !== 'run' && isDeliveredTo(graph, w.name, m))
      .toSorted((a, b) => a.at.localeCompare(b.at))
      .at(-1);
    const issue = newest && (yield* Effect.option(readSubject(run.subject)));
    if (!issue || Option.isNone(issue)) return undefined;
    const { labels, events: found } = issue.value;
    const result = yield* runSessionHooks(graph, run, { labels, events: found });
    return result.call ? undefined : newest.id;
  });

export const readEventOutcome = (graph: Graph, w: Workflow, run: Run, t?: IssueWithPull) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const all = yield* store.list();
    const runs = all.filter(r => isSameSubject(r, run));
    const since = run.eventCursor ?? run.started;
    const events = t
      ? getEvents(t).filter(m => m.source === undefined && m.at > since && (!isQuiet(w) || m.call !== undefined))
      : [];
    const branch = (n: number) => [t?.issue, t?.pull].find(x => x?.number === n)?.pull?.branch;
    const owned = events.filter(m => isRemark(m) && pickOwnerRun(graph, all, m, branch(m.issue))?.id === run.id);
    const trace = yield* writeOwned(run, yield* Stream.runCollect(store.read(run.id)), owned);
    const fresh = [...events, ...findUntakenCalls(trace)];
    const cleared = yield* readClearingEvent(graph, w, run, fresh);
    const take = (m: Event) => pickEventOutcome(graph, w, run, { runs, cleared }, m, fresh);
    const kept = fresh.filter(m => take(m) && !(isRemark(m) && take(m)!.kind === 'answer'));
    const outcome = mergeOutcomes(kept.map(m => take(m)!));
    const at = pickNewest(since, ...kept.flatMap(m => (m.source === undefined ? [m.at] : [])))!;
    return outcome && { outcome, at, events: kept };
  });

export const readQueuedOutcome = (graph: Graph, w: Workflow, run: Run, issue: boolean) =>
  Effect.gen(function* () {
    const t = issue ? Option.getOrUndefined(yield* Effect.option(readIssueWithPull(w, run, graph))) : undefined;
    if (t) yield* writeReceivedEvents(run, getEvents(t));
    return { t, queued: yield* readEventOutcome(graph, w, run, t) };
  });
