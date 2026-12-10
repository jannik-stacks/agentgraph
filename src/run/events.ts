import type { Rpc } from 'effect/rpc';
import { Effect, Option, Schema, Stream } from 'effect';
import { formatEventKey, makeSubject, readIssueNumber, type VerbCall } from '../event.ts';
import { type Issue, type Event, findBranchPull } from '../plugins/events.ts';
import { type RequestHost, readPluginHost } from '../plugin.ts';
import { type Requests, SessionResult } from '../requests.ts';
import type { Draft } from '../proposal.ts';
import { readPolicyWait } from './policy.ts';
import { getSha } from '../hash.ts';
import type { Graph } from '../folder.ts';
import { type Workflow, findRunPull, formatRunBranch, isRunDone, getStepTools, isHumanWaitStep } from '../workflow.ts';
import { findCalls, findUntakenCalls, getCallOutcome, makeCallEvent, mergeOutcomes } from '../verbs.ts';
import {
  findSubjects,
  runSubjectEffect,
  getEvents,
  type IssueWithPull,
  readSubject,
  ReadSubject,
  Subjects,
  writeSubject,
  type TrackerError,
} from '../subjects.ts';
import { Store, type StoreError } from '../store.ts';
import { type KeyLocation, readClaim, readKey } from '../keys.ts';
import { makeDispatch } from '../dispatch.ts';
import { spendMeasures, type Watch } from '../result.ts';
import { readTotal } from './totals.ts';
import { findRunInstance } from './served.ts';
import { formatCause } from '../read.ts';
import { type Run, type RunRecord, type Trace } from '../record.ts';

const callWaiters = new Map<string, Set<() => void>>();

export const runCallWaiters = (runDir: string) => callWaiters.get(runDir)?.forEach(wake => wake());

export const queueVerbCall = (run: Pick<RunRecord, 'id' | 'step'>, call: VerbCall) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const trace = yield* Stream.runCollect(store.read(run.id));
    if (!trace.some(t => 'call' in t && t.call.id === call.id))
      yield* store.trace(run.id, { at: call.at, step: run.step, call });
  });

export const waitForCall = (runDir: string) =>
  Effect.callback<void>(resume => {
    const waiters = callWaiters.get(runDir) ?? new Set();
    const wake = () => resume(Effect.void);
    callWaiters.set(runDir, waiters.add(wake));
    return Effect.sync(() => waiters.delete(wake) && !waiters.size && callWaiters.delete(runDir));
  });

export const readIssueWithPull = (
  graph: Pick<Graph, 'workflows'>,
  run: Run
): Effect.Effect<IssueWithPull, TrackerError | StoreError, Store | Subjects> =>
  Effect.gen(function* () {
    const w = graph.workflows[run.workflow]!;
    const issue = yield* readSubject(run.subject);
    const store = yield* Store;
    const readWorkedPull = Effect.gen(function* () {
      const runs = (yield* store.list({ subject: run.subject })).toSorted((a, b) => b.started.localeCompare(a.started));
      const branch = runs.map(r => formatRunBranch(graph.workflows[r.workflow], r, [issue])).find(Boolean);
      return branch === undefined ? undefined : findBranchPull(yield* findSubjects({ branch }), branch)?.number;
    });
    const pull = issue.pull
      ? undefined
      : w.branch === undefined
        ? (run.replyTo?.find(s => s.issue !== readIssueNumber(run.subject))?.issue ?? (yield* readWorkedPull))
        : findRunPull(w, run, yield* findSubjects(isRunDone(run) ? {} : { state: 'open' }))?.number;
    const typed = findCalls(yield* Stream.runCollect(store.read(run.id)), false)
      .filter(call => call.verb !== 'input')
      .map(makeCallEvent);
    const review = pull !== undefined ? yield* readSubject(pull) : undefined;
    const add = (t: Issue & { events: Event[] }) => {
      const own = typed.filter(m => ((m.on ?? m.issue) === review?.number) === (t === review));
      const findStart = (m: Event) =>
        own.find(c => c.call?.verb === 'start' && c.comment?.id && c.comment.id === m.comment?.id);
      const events = t.events.map(m => {
        const start = findStart(m);
        return start?.call ? { ...m, call: start.call } : m;
      });
      return { ...t, events: [...events, ...own.filter(c => !t.events.some(m => findStart(m) === c))] };
    };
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

export const writeReceivedEvents = (run: Pick<Run, 'id' | 'step'>, events: readonly Event[], since?: string) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const lines = yield* Stream.runCollect(store.read(run.id));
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

export const findRouter = (graph: Pick<Graph, 'workflows' | 'agents'>) =>
  Object.values(graph.workflows).find(
    w => w.on.issue_comment && w.steps.some(s => getStepTools(s, graph.agents).some(t => t.endsWith('.tell')))
  );

export const isDeliveredTo = (graph: Graph, name: string) =>
  !findRouter(graph) || !!graph.workflows[name]?.on.issue_comment;

export const getReplyKey = (id: string, key?: string, kind = 'answer') => getSha(JSON.stringify([id, key, kind]));

export const findUnansweredCalls = (run: Pick<Run, 'id'>, trace: readonly Trace[]) => {
  const landed = new Set(trace.flatMap(t => ('applied' in t && t.applied.ok ? [t.applied.operation] : [])));
  const isAnswered = (m: VerbCall) =>
    ['answer', 'refuse'].some(kind =>
      landed.has(getReplyKey(run.id, formatEventKey(m.on ?? m.issue ?? 0, m.input.comment || m.id), kind))
    );
  return findUntakenCalls(trace).filter(m => m.verb === 'input' || !isAnswered(m));
};

export const writeDelivered = (run: Pick<RunRecord, 'id' | 'step'>, calls: readonly VerbCall[]) =>
  Effect.gen(function* () {
    const inputs = calls.filter(call => call.verb === 'input');
    if (!inputs.length) return;
    const store = yield* Store;
    const before = yield* Stream.runCollect(store.read(run.id));
    const known = new Set(before.flatMap(line => ('delivered' in line ? line.delivered.events : [])));
    const events = inputs.filter(call => !known.has(call.id)).map(call => call.id);
    if (events.length)
      yield* store.trace(run.id, { at: new Date().toISOString(), step: run.step, delivered: { events } });
  });

export const writeHandled = (run: Pick<Run, 'id' | 'step'>, calls: readonly Pick<VerbCall, 'id'>[], why?: string) =>
  calls.length === 0
    ? Effect.void
    : Effect.flatMap(Store, s =>
        s.trace(run.id, {
          at: new Date().toISOString(),
          step: run.step,
          handled: { events: calls.map(m => m.id), ...(why !== undefined && { why }) },
        })
      );

export const findAnswerer = (w: Workflow, step: string) => {
  const wait = [w.steps.find(s => s.name === step), ...w.steps].find(s => s !== undefined && isHumanWaitStep(s));
  const agents = w.steps.filter(s => 'agent' in s.does);
  const to = wait
    ? (w.steps.find(s => s.name === wait.back?.to) ?? wait)
    : (agents.find(s => s.name === step) ?? agents.at(-1));
  return to && 'agent' in to.does ? { wait, to, agent: to.does.agent } : undefined;
};

export const pickCallOutcome = (w: Workflow, run: RunRecord, m: VerbCall) =>
  (m.run ?? (m.verb === 'stop' && run.id)) === run.id ? getCallOutcome(w, run, m) : undefined;

export const makeRunContext = (graph: Graph, plugin: string) => ({
  claim: async (at: KeyLocation, name: string, key: string, step?: string) =>
    graph.registry.keys[at]?.[key]?.plugin === plugin ? readClaim(graph.keys, at, name, key, step) : undefined,
});

export const readHooks = (graph: Graph) =>
  Effect.gen(function* () {
    const subjects = Option.getOrUndefined(yield* Effect.serviceOption(Subjects));
    const host = yield* Effect.orDie(readPluginHost(graph.registry.env));
    const runPromise = Effect.runPromiseWith(yield* Effect.context<Store>());
    const write = (run: RunRecord, issue: number, proposal: typeof Draft.Type) =>
      Effect.gen(function* () {
        if (!run.subject || !subjects) return { proposal, ok: false, reason: 'this run has no source binding' };
        const applied = yield* writeSubject(makeSubject(run.subject, issue), proposal).pipe(
          Effect.provideService(Subjects, subjects)
        );
        yield* (yield* Store).trace(run.id, { at: new Date().toISOString(), step: run.step, applied });
        return applied;
      }).pipe(
        Effect.tapErrorTag('TrackerError', e => Effect.logWarning(`${proposal.kind} for run ${run.id}`, e)),
        Effect.catchTag('TrackerError', e => Effect.succeed({ proposal, ok: false, reason: e.message }))
      );
    const open = (run: RunRecord, signal: AbortSignal, bound: readonly number[]) => (plugin: string) => ({
      ...graph.registry.contexts[plugin]!(host),
      signal,
      repo: graph.repo,
      ...(subjects && { tracker: subjects.tracker }),
      ...makeRunContext(graph, plugin),
      key: readKey(graph.keys, plugin, run),
      write: async (issue: number, proposal: typeof Draft.Type) =>
        run.subject && [readIssueNumber(run.subject), ...bound].includes(issue)
          ? runPromise(write(run, issue, proposal))
          : { proposal, ok: false, reason: `issue ${issue} is outside this call` },
    });
    return graph.registry.hooks.map(hook => ({
      ...hook,
      context: (run: RunRecord, signal: AbortSignal, bound: readonly number[], input: unknown) =>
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

export const runHook = <A, I>(
  hook: {
    context: (run: RunRecord, signal: AbortSignal, bound: readonly number[], input: I) => RequestHost;
  },
  run: RunRecord,
  result: Schema.Codec<A, unknown>,
  call: (input: I, context: RequestHost) => unknown,
  bound: readonly number[],
  input: I
) =>
  Effect.tryPromise({ try: async signal => call(input, hook.context(run, signal, bound, input)), catch: e => e }).pipe(
    Effect.timeout('30 seconds'),
    Effect.flatMap(Schema.decodeUnknownEffect(result, { onExcessProperty: 'error' }))
  );

type SessionFacts = Pick<Rpc.Payload<Requests['session.checked']>, 'labels' | 'events' | 'stop'>;

export const runSessionHooks = <R extends RunRecord>(graph: Graph, run: R, input: SessionFacts) =>
  Effect.gen(function* () {
    const current = { ...run };
    delete current.minutes;
    delete current.costNote;
    const served = yield* findRunInstance(graph, run.id);
    const instance = served.name;
    const spend = yield* readRunSpend(run.id);
    const hookInput = { ...input, spend, minutes: graph.limits.minutes, run: { id: run.id, instance } };
    let call: NonNullable<NonNullable<typeof SessionResult.Type>['call']> | undefined;
    const waits: string[] = served.initializing ? ['Plugins are initializing'] : [];
    const watches: Record<string, Watch> = {};
    for (const hook of yield* readHooks(graph)) {
      if (
        !hook.session ||
        (hook.plugin !== run.subject?.plugin && graph.registry.handlers.get(ReadSubject._tag)?.plugin === hook.plugin)
      )
        continue;
      const patch = yield* runHook(hook, current, SessionResult, hook.session, [], hookInput).pipe(
        Effect.catch(e =>
          Effect.succeed<typeof SessionResult.Type>({
            wait: `the ${hook.plugin} plugin failed: ${formatCause(e)}`,
          })
        )
      );
      if (patch?.minutes !== undefined) current.minutes = Math.min(patch.minutes, current.minutes ?? Infinity);
      if (patch?.costNote !== undefined) current.costNote = patch.costNote;
      if (patch?.wait !== undefined) waits.push(patch.wait);
      if (patch?.call) call = patch.call;
      if (patch?.watch) watches[hook.plugin] = patch.watch;
    }
    const policy = yield* readPolicyWait(run.id);
    if (policy !== undefined) waits.push(policy);
    return { run: current, call, watches, wait: waits.length ? waits.join('; ') : undefined };
  });

export const readCallOutcome = (w: Workflow, run: RunRecord) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const fresh = findUntakenCalls(yield* Stream.runCollect(store.read(run.id)));
    const take = (m: VerbCall) => pickCallOutcome(w, run, m);
    const kept = fresh.filter(m => take(m));
    const outcome = mergeOutcomes(kept.map(m => take(m)!));
    const at = pickNewest(run.started, ...kept.flatMap(m => (m.source.origin === 'run' ? [] : [m.at])))!;
    return outcome && { outcome, at, events: kept };
  });

export const readQueuedOutcome = (graph: Graph, w: Workflow, run: RunRecord, source: boolean) =>
  Effect.gen(function* () {
    const t =
      source && run.subject
        ? Option.getOrUndefined(
            yield* Effect.option(runSubjectEffect(readIssueWithPull(graph, { ...run, subject: run.subject })))
          )
        : undefined;
    if (t) yield* writeReceivedEvents(run, getEvents(t));
    return { t, queued: yield* readCallOutcome(w, run) };
  });
