import { Effect, Schedule, Stream } from 'effect';
import {
  findSubjects,
  makeOpenListing,
  readSubject,
  runSubjectRequest,
  Subjects,
  writeSubject,
  type TrackerError,
} from '../subjects.ts';
import { type VerbCall, isRunOn, isSameSubject, formatEventKey, makeSubject } from '../event.ts';
import { findBranchPull } from '../plugins/events.ts';
import { type Graph, makeRunGraph } from '../folder.ts';
import { Store, isLockHeld, readLockedRun, type StoreError } from '../store.ts';
import { makeOutcomeLine } from '../trace.ts';
import {
  findRunPull,
  formatRunBranch,
  makeRunWithFreshRound,
  transition,
  type Workflow,
  isHumanWaitStep,
  isRunDone,
  formatSettled,
} from '../workflow.ts';
import { findCalls, isParked, mergeOutcomes, pickVerbTarget } from '../verbs.ts';
import { type Services, formatFailure } from './execute.ts';
import {
  findRouter,
  pickNewest,
  isDeliveredTo,
  pickCallOutcome,
  getReplyKey,
  writeHandled,
  findUnansweredCalls,
  queueVerbCall,
} from './events.ts';
import { pickMovedRun, writeRun, runEndChecks, writeOnce, useRunLink } from './settle.ts';
import { runUnaskedStatusHooks } from './live.ts';
import { findResumedStart, startPendingRun, startWorkflowRun } from './start.ts';
import { runAside } from './aside.ts';
import { PickStart } from '../plugins/start/requests.ts';
import { runCatchUp, runFollow } from './pull/follow.ts';
import { runSteps } from './steps.ts';
import { type Outcome, type Run, type Trace } from '../record.ts';
import { readRunGraph } from './definition.ts';

const logged = (r: Run) => (e: StoreError) => Effect.as(Effect.logError(`run ${r.id}`, e), r);

const findLastMove = (trace: readonly Trace[]) =>
  trace.findLast(t => !['call', 'event', 'inputs', 'tried', 'handled', 'delivered'].some(k => k in t))?.at;

const isEngineRetryDue = (id: string) =>
  Effect.map(
    Effect.flatMap(Store, s => Stream.runCollect(s.read(id))),
    trace => {
      const tries = trace.filter(t => 'outcome' in t && t.outcome.kind === 'answer' && t.outcome.retried);
      const last = findLastMove(trace);
      return tries.length < 5 && (!last || Date.now() - Date.parse(last) >= 600_000 * 2 ** tries.length);
    }
  );

export type DriveFork = (
  id: string,
  effect: Effect.Effect<Run | undefined, never, Services>
) => Effect.Effect<void, never, Services>;

const withLockedRun = <A, E, R>(id: string, f: (r: Run) => Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.flatMap(readLockedRun(id), r => (r ? f(r) : Effect.void)));

const readSync = (
  graph: Graph,
  options: {
    issue?: number;
    marked?: boolean | undefined;
    fork?: DriveFork | undefined;
    calls?: readonly VerbCall[];
    listing?: ReturnType<typeof findSubjects>;
  } = {}
) =>
  Effect.gen(function* () {
    const { issue: only, marked = false, fork, calls = [], listing } = options;
    const store = yield* Store;
    const { tracker } = yield* Subjects;
    const subject = only === undefined ? undefined : makeSubject(tracker, only);
    const mine = (r: Pick<Run, 'subject'>) => r.subject.plugin === tracker.plugin && isRunOn(r, subject);
    const all = (yield* store.list()).filter(run => run.subject.plugin === tracker.plugin);
    const runs = all.filter(mine);
    const waiting = runs.filter(r => !isRunDone(r)).map(r => r.started);
    const cursor = [pickNewest(...runs.map(r => r.started)), ...waiting].toSorted()[0] ?? '';
    const issues = yield* listing!;
    const recorded = yield* Effect.forEach(
      runs.filter(r => !isRunDone(r) || (r.ended ?? '') >= cursor),
      r =>
        Effect.map(Stream.runCollect(store.read(r.id)), trace =>
          findCalls(trace, false).filter(call => call.verb !== 'restart' || (!r.workspace && !r.opener))
        )
    );
    const latest = [
      ...calls,
      ...recorded.flat().filter(m => m.verb === 'restart' && m.at > cursor && !calls.some(c => c.id === m.id)),
    ];
    const touched: Run[] = [];
    return {
      graph,
      only,
      tracker,
      marked,
      fork,
      store,
      mine,
      all,
      runs,
      issues,
      listing,
      touched,
      calls,
      events: latest.filter(m => only === undefined || m.issue === only),
      triggered: Object.values(graph.workflows).filter(w => w.on.issue_comment),
      router: findRouter(graph)?.name,
      used: new Set<VerbCall>(),
      traceAsk: (r: Run, question: string) => store.trace(r.id, makeOutcomeLine(r.step, { kind: 'ask', question }, r)),
      findReplyThreads: (ms: readonly VerbCall[]): NonNullable<Run['replyTo']> => {
        const places = ms.flatMap(m => {
          const issue = m.on ?? m.issue;
          return issue === undefined ? [] : [{ issue, ...(m.input.comment && { id: m.input.comment }) }];
        });
        return places.filter((s, i) => places.findIndex(t => t.id === s.id && t.issue === s.issue) === i);
      },
      writeCallLine: (run: Run, m: VerbCall) =>
        calls.includes(m) ? queueVerbCall(run, m.verb === 'answer' ? { ...m, run: run.id } : m) : Effect.void,
      current: (r: Run) => touched.find(t => t.id === r.id) ?? r,
      record: (run: Run, outcome: Outcome, next: Run) =>
        Effect.gen(function* () {
          yield* store.trace(run.id, makeOutcomeLine(run.step, outcome, next));
          touched.push(yield* writeRun(graph, next));
        }),
    };
  });

type SyncState = Effect.Success<ReturnType<typeof readSync>>;

const isAnswer = (m: VerbCall) => m.verb === 'answer';
const isCommentCall = (m: VerbCall) => !!m.input.comment;

const writeRefusals = (run: Run, comments: readonly VerbCall[], why: string) =>
  Effect.forEach(comments, m =>
    Effect.gen(function* () {
      const place = m.on ?? m.issue ?? 0;
      const op = getReplyKey(run.id, formatEventKey(place, m.input.comment || m.id), 'refuse');
      const refusal = { kind: 'refuse', why, ...(m.input.comment && { comment: m.input.comment }) };
      const posted = yield* writeOnce(run, place, op, writeSubject(makeSubject(run.subject, place), refusal)).pipe(
        useRunLink(run),
        Effect.catchTag('TrackerError', e => Effect.as(Effect.logWarning(`refusal for run ${run.id}`, e), undefined))
      );
      if (posted?.ok) yield* writeHandled(run, [m], why);
    })
  );

const asideStopped = 'Stopped after two tries. A new comment tries again.';

const runAsideOn = (
  s: SyncState,
  w: Workflow,
  run: Run,
  trace: readonly Trace[],
  comments: readonly VerbCall[],
  pr: Parameters<typeof runAside>[4],
  wake: (r: Run, given: readonly VerbCall[]) => Effect.Effect<Run, StoreError, Services>
) => {
  const tries = (m: VerbCall) =>
    isCommentCall(m) ? trace.flatMap(t => ('tried' in t && t.tried.events.includes(m.id) ? [t.tried] : [])) : [];
  return Effect.gen(function* () {
    const spent = comments.filter(m => tries(m).length >= 2);
    for (const m of spent) yield* writeRefusals(run, [m], `${tries(m).at(-1)!.why.split('\n')[0]} ${asideStopped}`);
    const given = comments.filter(m => !spent.includes(m));
    if (!given.length) return undefined;
    const events = given.map(m => m.id);
    const settled = yield* runAside(s.graph, w, run, given, pr, r => wake(r, given));
    if ('why' in settled) return yield* Effect.as(writeRefusals(run, given, settled.why), undefined);
    if (!('failed' in settled)) return yield* Effect.as(writeHandled(run, given), settled);
    yield* s.traceAsk(run, settled.failed);
    yield* s.store.trace(run.id, {
      at: new Date().toISOString(),
      step: run.step,
      tried: { events, why: settled.failed },
    });
    return settled;
  });
};

const answerDoneRun = (s: SyncState, w: Workflow, run: Run, trace: readonly Trace[], answers: readonly VerbCall[]) =>
  Effect.gen(function* () {
    const branch = formatRunBranch(w, run);
    const pr = branch === undefined ? undefined : findBranchPull(yield* findSubjects({ branch }), branch);
    yield* runAsideOn(s, w, run, trace, answers, pr, (r, given) =>
      Effect.succeed({ ...r, replyTo: s.findReplyThreads(given) })
    );
    const left = findUnansweredCalls(run, yield* Stream.runCollect(s.store.read(run.id)));
    if (left.some(isAnswer)) return;
    const { pendingCalls: _, ...rest } = (yield* s.store.get(run.id)) ?? run;
    yield* s.store.put(rest);
  });

const answerRuns = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, store, events, used, issues } = s;
    const due = (r: Run) => !r.pendingStart && (!isRunDone(r) || !!r.pendingCalls);
    const answerRun = (id: string, ended = false) =>
      withLockedRun(id, run =>
        Effect.gen(function* () {
          if (!due(run) || (ended && !isRunDone(run))) return;
          const at = run.started;
          const saved = yield* readRunGraph(graph, run);
          const w = saved.workflows[run.workflow];
          const trace = yield* Stream.runCollect(store.read(run.id));
          const queued = findUnansweredCalls(run, trace);
          const received = queued.filter(m => !events.some(e => e.source.origin === m.source.origin && e.id === m.id));
          if (!w) return;
          if (isRunDone(run))
            return yield* answerDoneRun({ ...s, graph: saved }, w, run, trace, received.filter(isAnswer));
          const step = w.steps.find(s => s.name === run.step);
          const human = step !== undefined && isHumanWaitStep(step);
          const question = trace.findLast(t => 'outcome' in t && t.outcome.kind === 'ask')?.at;
          const fresh = [...events, ...received].filter(
            m =>
              (m.run !== undefined
                ? m.run === run.id
                : m.issue !== undefined && isSameSubject(run, { subject: makeSubject(s.tracker, m.issue) })) &&
              queued.some(q => q.id === m.id) &&
              !used.has(m) &&
              (isParked(run)
                ? (m.verb === 'stop' && m.run === run.id) || m.at > (findLastMove(trace) ?? at)
                : human || !isCommentCall(m) || m.at > (question ?? at))
          );
          const taken = (m: VerbCall) => {
            if (m.verb === 'input' && (run.workspace || run.opener)) return undefined;
            const o = pickCallOutcome(w, run, m);
            return o && (o.kind === 'stop' || run.status !== 'running') ? o : undefined;
          };
          const answers = fresh.filter(m => taken(m));
          const m = answers.find(a => taken(a)!.kind !== 'answer') ?? answers[0];
          if (!m) return;
          const took = taken(m)!.kind !== 'answer' ? [m] : answers;
          for (const a of took) used.add(a);
          const outcome = mergeOutcomes([m, ...took.filter(a => a !== m)].map(a => taken(a)!))!;
          const asking = outcome.kind === 'answer' && step !== undefined && isHumanWaitStep(step);
          const pr = findRunPull(w, run, issues);
          const wake = (r: Run, given: readonly VerbCall[]) =>
            Effect.as(s.writeCallLine(run, m), makeRunWithFreshRound(w, { ...r, replyTo: s.findReplyThreads(given) }));
          const aside = asking && !(step.back && (!pr || m.source.origin === 'run'));
          const settled = aside
            ? yield* runAsideOn({ ...s, graph: saved }, w, run, trace, took, pr, wake)
            : {
                run: yield* wake(run, took),
                ...(asking && { outcome: { kind: 'back', why: outcome.text } as const }),
              };
          const last = pickNewest(at, ...took.map(a => a.at))!;
          if (!settled) return;
          if ('failed' in settled && took.every(isCommentCall)) return;
          if ('failed' in settled) {
            const parked = {
              ...settled.run,
              waiting: { on: 'engine' },
              retried: true,
              reason: settled.failed,
            } as const;
            return yield* writeRun(graph, run.retried ? parked : { ...settled.run, retried: true });
          }
          const next = transition(w, settled.run, settled.outcome ?? outcome);
          yield* s.record(run, outcome, pickMovedRun(run, { ...next, ...(isRunDone(next) && { ended: last }) }));
          if (!aside) yield* writeHandled(run, took);
        })
      );
    const ids = s.runs.filter(r => due(s.current(r))).toSorted((a, b) => b.started.localeCompare(a.started));
    for (const { id } of ids) yield* answerRun(id);
    for (const { id } of ids.filter(r => !isRunDone(r))) yield* answerRun(id, true);
  });

const wakeParentRuns = ({ graph, runs, touched, all, record }: SyncState) =>
  Effect.gen(function* () {
    for (const before of runs.filter(r => r.status === 'waiting' && !touched.some(t => t.id === r.id)))
      yield* withLockedRun(before.id, parent =>
        Effect.gen(function* () {
          if (parent.status !== 'waiting') return;
          const w = (yield* readRunGraph(graph, parent)).workflows[parent.workflow];
          const waited = parent.waiting && 'id' in parent.waiting && parent.waiting.id;
          const child = all.find(c => c.parent === parent.id && c.id === waited && c.status !== 'running');
          if (child?.waiting && 'why' in child.waiting) return;
          const due =
            !child &&
            parent.waiting &&
            'on' in parent.waiting &&
            parent.waiting.on === 'engine' &&
            (yield* isEngineRetryDue(parent.id));
          if (!w || (!child && !due)) return;
          const outcome: Outcome = child
            ? { kind: 'answer', text: formatSettled(child) }
            : {
                kind: 'answer',
                text: 'Tried again after an engine error. Go on from where the run was.',
                retried: true,
              };
          const next = transition(w, parent, outcome);
          yield* record(parent, outcome, child ? next : pickMovedRun(parent, next));
        })
      );
  });

const startSyncRun = (s: SyncState, w: Workflow, issue: number, at: string, m?: VerbCall, restart?: string) =>
  Effect.gen(function* () {
    const { step, ...kept } = findResumedStart(s.all.map(s.current), w, makeSubject(s.tracker, issue), restart);
    const seed = { ...kept, ...(m && { replyTo: s.findReplyThreads([m]) }), started: at };
    const call = m && s.calls.includes(m) && { call: m };
    const p = { workflow: w.name, issue, ...(step && { step }) };
    const run = yield* startWorkflowRun(s.graph, p, seed, { inputs: true, ...call });
    if (run) s.touched.push(run);
    return run;
  });

const startTriggeredRuns = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, runs, events, router } = s;
    const busy = runs.map(s.current).filter(r => !isRunDone(r));
    for (const m of events) {
      const prior = m.run && runs.find(run => run.id === m.run);
      const saved = prior ? yield* readRunGraph(graph, prior) : graph;
      const issue = m.issue ?? 0;
      const isOn = (r: Pick<Run, 'subject'>) => isSameSubject(r, { subject: makeSubject(s.tracker, issue) });
      const target = pickVerbTarget(saved, runs.filter(isOn), m, router);
      if ('why' in target) continue;
      if (['stop', 'cancel', 'resume'].includes(target.verb) || (target.verb === 'answer' && target.run)) continue;
      const restart = target.verb === 'restart' ? (target.input.step ?? '') : undefined;
      const w = target.workflow ?? s.triggered[0];
      if (!w || (s.used.has(m) && restart === undefined) || !m.source.trusted) continue;
      const old =
        restart === undefined && runs.some(r => isOn(r) && isDeliveredTo(graph, r.workflow) && m.at <= r.started);
      const held = busy.some(
        r => isOn(r) && (restart === undefined ? isDeliveredTo(graph, r.workflow) : r.workflow === w.name)
      );
      if (held || old) continue;
      const run = yield* startSyncRun({ ...s, graph: saved }, w, issue, m.at, m, restart);
      if (!run) continue;
      busy.push(run);
    }
  });

const startUnmarkedRun = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, only } = s;
    if (only === undefined || s.marked || s.runs.some(r => !isRunDone(r))) return;
    if (s.touched.some(r => isSameSubject(r, { subject: makeSubject(s.tracker, only) }))) return;
    const { events } = yield* readSubject(only);
    const { workflow } = yield* runSubjectRequest(PickStart, only, {
      events,
      on: Object.fromEntries(Object.values(graph.workflows).map(w => [w.name, w.on])),
    });
    if (workflow) yield* startSyncRun(s, graph.workflows[workflow]!, only, new Date().toISOString());
  });

const followMovedBases = ({ graph, runs, current, issues, traceAsk }: SyncState) =>
  Effect.gen(function* () {
    for (const r of runs.map(current).filter(r => r.stackBase && !isRunDone(r) && !r.pendingStart)) {
      const saved = yield* readRunGraph(graph, r);
      const w = saved.workflows[r.workflow];
      if (!w) continue;
      yield* runFollow(w, r, issues, makeRunGraph(saved, r)).pipe(
        Effect.catch(e =>
          Effect.gen(function* () {
            yield* Effect.logError(`follow run ${r.id}`, e);
            if (e._tag === 'SandboxError') yield* traceAsk(r, formatFailure(e));
          })
        )
      );
    }
  });

const findCatchUp = ({ graph, all, touched, issues }: SyncState, r: Run) =>
  Effect.gen(function* () {
    if ((!r.definition && !r.checkout && !r.startCommit) || !issues.some(issue => issue.pull)) return;
    if (r.status !== 'waiting' && r.status !== 'done') return;
    if (r.onto || isParked(r) || r.pendingStart || (r.waiting && 'why' in r.waiting)) return;
    if ([...all, ...touched].some(o => isSameSubject(o, r) && o.workflow === r.workflow && o.started > r.started))
      return;
    const saved = yield* readRunGraph(graph, r);
    const w = saved.workflows[r.workflow];
    if (!w?.steps.some(isHumanWaitStep) || all.some(c => c.parent === r.id && !isRunDone(c))) return;
    const branch = findRunPull(w, r, issues)?.pull;
    return branch && runCatchUp(w, r, makeRunGraph(saved, r), branch);
  });

const runEach = (
  { fork, graph }: SyncState,
  runs: Run[],
  f: (r: Run) => Effect.Effect<Run | undefined, StoreError, Services>
) =>
  fork
    ? Effect.as(
        Effect.forEach(runs, r => fork(r.id, f(r).pipe(Effect.catch(logged(r))))),
        []
      )
    : Effect.map(Effect.forEach(runs, f, { concurrency: graph.limits.parallel }), rs => rs.filter(r => !!r));

export const syncIssue = (
  graph: Graph,
  options: Parameters<typeof readSync>[1] = {}
): Effect.Effect<Run[], TrackerError | StoreError, Services> =>
  Effect.gen(function* () {
    if (!options.listing) {
      const { listing, cached } = yield* makeOpenListing();
      return yield* Effect.provideService(syncIssue(graph, { ...options, listing }), Subjects, cached);
    }
    const s = yield* readSync(graph, options);
    for (const r of s.runs.filter(r => r.pendingStart))
      yield* startPendingRun(graph, r).pipe(
        Effect.map(ready => ready && s.touched.push(ready)),
        Effect.catch(e => Effect.logError(`run ${r.id}`, e))
      );
    for (const run of s.runs.filter(run => run.checkRequest)) {
      const ready = yield* runEndChecks(graph, run.id);
      if (ready) s.touched.push(ready);
    }
    yield* answerRuns(s);
    yield* wakeParentRuns(s);
    yield* Effect.all([startTriggeredRuns(s), startUnmarkedRun(s)]);
    yield* followMovedBases(s);
    const listed = (yield* s.store.list()).filter(r => s.mine(r) && !r.pendingStart);
    const inputs = new Set(
      (yield* Effect.filter(
        listed.filter(run => run.status === 'waiting' && (run.workspace || run.opener)),
        run =>
          Effect.map(Stream.runCollect(s.store.read(run.id)), trace =>
            findUnansweredCalls(run, trace).some(call => call.verb === 'input')
          )
      )).map(run => run.id)
    );
    const caught = new Map(
      yield* Effect.forEach(listed, r => Effect.map(findCatchUp(s, r), effect => [r.id, effect] as const))
    );
    const catchUp = (run: Run) => caught.get(run.id);
    const driven = yield* runEach(
      s,
      listed
        .filter(r => r.status === 'running' || (r.waiting && 'why' in r.waiting) || inputs.has(r.id) || catchUp(r))
        .toSorted((a, b) => a.started.localeCompare(b.started)),
      r =>
        Effect.flatMap(readRunGraph(s.graph, r), saved =>
          runSteps(saved.workflows[r.workflow]!, r, saved, s.listing, catchUp)
        ).pipe(
          Effect.retry({ while: e => !!s.fork && isLockHeld(e), schedule: Schedule.spaced('1 second') }),
          Effect.map(({ run, drove }) => (drove ? run : undefined)),
          Effect.catch(logged(r))
        )
    );
    const pending = [...listed.filter(r => !driven.some(d => d.id === r.id)), ...driven].filter(r => r.pendingChecks);
    const ended = yield* runEach(s, pending, r => runEndChecks(s.graph, r.id));
    yield* runUnaskedStatusHooks(s.graph, [...new Map([...listed, ...driven, ...ended].map(r => [r.id, r])).values()]);
    const moved = [...s.touched.filter(r => !driven.some(d => d.id === r.id)), ...driven];
    return [...moved.filter(r => !ended.some(e => e.id === r.id)), ...ended];
  });
