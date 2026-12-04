import { Effect, Schema, Stream } from 'effect';
import { findSubjects, readSubject, readSubjectEvents, Subjects, writeSubject } from '../subjects.ts';
import {
  type Event,
  type VerbCall,
  findBranchPull,
  isRunOn,
  makeSubject,
  readIssueNumber,
  isSameSubject,
} from '../event.ts';
import { PluginMetadata } from '../meta.ts';
import { type Graph, makeRunGraph } from '../folder.ts';
import { Sandbox } from '../sandbox.ts';
import { Store, readLockedRun } from '../store.ts';
import { makeOutcomeLine } from '../trace.ts';
import {
  begin,
  findTrustedLabel,
  makeRunWithFreshRound,
  transition,
  type Workflow,
  isHumanWaitStep,
  isRunDone,
} from '../workflow.ts';
import { isParked, makeCallEvent, mergeOutcomes, pickVerbTarget } from '../verbs.ts';
import { type Services, formatFailure } from './execute.ts';
import {
  pickTriggerSettings,
  findRouter,
  pickNewest,
  isDeliveredTo,
  readContinuedRun,
  pickEventOutcome,
  findCallEvents,
  readClearingEvent,
  writeReceivedEvents,
  pickOwnerRun,
  formatEventKey,
  getReplyKey,
  writeHandled,
  writeTakenEvents,
  findUnansweredCalls,
} from './events.ts';
import { writeMovedStatus, writeStatus, runEndChecks, writeOnce, useRunLink } from './settle.ts';
import { findResumedStart, formatSettled, makeRunStart, queueVerbCall, startRun } from './start.ts';
import { runAside } from './aside.ts';
import { runCatchUp, runFollow } from './pull/follow.ts';
import { findHold, findRunPull, formatRunBranch } from './pull/branch.ts';
import { runSteps } from './steps.ts';
import { type Outcome, type Run, type StoreError, type Trace, TrackerError } from '../types.ts';

export const parseRunMeta = (meta: Run['meta']) =>
  Schema.decodeUnknownEffect(Schema.UndefinedOr(PluginMetadata))(meta).pipe(
    Effect.map(decoded => (decoded ? { meta: decoded } : {})),
    Effect.mapError(() => new TrackerError({ message: 'invalid run metadata' }))
  );

const logged = (r: Run) => (e: StoreError) => Effect.as(Effect.logError(`run ${r.id}`, e), r);

const findLastMove = (trace: readonly Trace[]) =>
  trace.findLast(t => !['call', 'event', 'inputs', 'owned', 'tried', 'handled'].some(k => k in t))?.at;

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
    meta?: Run['meta'];
    fork?: DriveFork | undefined;
    calls?: readonly VerbCall[];
    starts?: boolean;
  } = {}
) =>
  Effect.gen(function* () {
    const { issue: only, marked = false, meta, fork, calls = [] } = options;
    const supplied = yield* parseRunMeta(meta);
    const store = yield* Store;
    const { tracker } = yield* Subjects;
    const mine = (r: Pick<Run, 'subject'>) => isRunOn(r, only);
    const all = yield* store.list();
    const runs = all.filter(mine);
    const waiting = runs.filter(r => !isRunDone(r)).map(r => r.eventCursor ?? r.started);
    const cursor = [pickNewest(...runs.map(r => r.started)), ...waiting].toSorted()[0] ?? '';
    const issues = yield* findSubjects({ state: 'open' });
    const recorded = yield* Effect.forEach(
      runs.filter(r => !isRunDone(r) || (r.ended ?? '') >= cursor),
      r => Effect.map(Stream.runCollect(store.read(r.id)), trace => findCallEvents(trace, false))
    );
    const latest = [
      ...(yield* readSubjectEvents(
        cursor && new Date(Date.parse(cursor) - 1).toISOString(),
        pickTriggerSettings(graph)
      )),
      ...calls.map(c => makeCallEvent(c)),
      ...recorded.flat().filter(m => m.call?.verb === 'restart' && m.at > cursor && !calls.some(c => c.id === m.id)),
    ];
    const shut = (yield* Effect.forEach(
      latest.filter(m => (m.kind === 'merged' || m.kind === 'closed') && !issues.some(t => t.number === m.issue)),
      m =>
        readSubject(m.issue).pipe(
          Effect.catchTag('TrackerError', e => Effect.as(Effect.logWarning(`#${m.issue}`, e), []))
        )
    )).flat();
    const origin = new Map<Event, number>();
    const moveTo = (m: Event, issue: number) => {
      const moved = { ...m, issue };
      origin.set(moved, m.issue);
      return moved;
    };
    const unmove = (m: Event) => ({ ...m, issue: origin.get(m) ?? m.issue });
    const onRun = (m: Event): Event => {
      const pulls =
        m.kind === 'comment' ? [...issues, ...shut.filter(t => t.state === 'closed')] : [...issues, ...shut];
      const r = all.find(
        r =>
          !isRunOn(r, m.issue) &&
          graph.workflows[r.workflow] &&
          findRunPull(graph.workflows[r.workflow], r, pulls)?.number === m.issue
      );
      return r ? moveTo(m, readIssueNumber(r.subject)) : m;
    };
    const touched: Run[] = [];
    const isOwnedBy = (run: Run, m: Event) => {
      const on = origin.get(m) ?? m.issue;
      if (isRunOn(run, on)) return true;
      const branch = [...issues, ...shut].find(t => t.number === on)?.pull?.branch;
      const owner = pickOwnerRun(graph, all, { ...m, issue: on }, branch);
      if (owner) return owner.id === run.id;
      const w = graph.workflows[run.workflow];
      return isRunOn(run, on) || (w !== undefined && branch === formatRunBranch(w, run, issues));
    };
    return {
      graph,
      only,
      marked,
      fork,
      supplied,
      store,
      tracker,
      mine,
      all,
      runs,
      issues,
      latest,
      moveTo,
      unmove,
      onRun,
      isOwnedBy,
      touched,
      events: latest.map(onRun).filter(m => only === undefined || m.issue === only),
      triggered: Object.values(graph.workflows).filter(w => w.on.issue_comment),
      router: findRouter(graph)?.name,
      used: new Set<Event>(),
      traceAsk: (r: Run, question: string) => store.trace(r.id, makeOutcomeLine(r.step, { kind: 'ask', question }, r)),
      findReplyThreads: (ms: readonly Event[]): NonNullable<Run['replyTo']> => {
        const places = ms.map(m => {
          const c = m.kind === 'comment' ? m.comment : undefined;
          return {
            issue: origin.get(m) ?? m.issue,
            id: c?.id || m.id,
            ...((c?.path ?? c?.under) !== undefined && { under: c!.under ?? c!.id }),
          };
        });
        return places.filter((s, i) => places.findIndex(t => t.id === s.id && t.issue === s.issue) === i);
      },
      writeCallLine: (run: Run, m: Event) => {
        const call = calls.find(c => c.id === m.id);
        return call ? queueVerbCall(run, call, supplied.meta) : Effect.void;
      },
      current: (r: Run) => touched.find(t => t.id === r.id) ?? r,
      record: (run: Run, outcome: Outcome, next: Run) =>
        Effect.gen(function* () {
          yield* store.trace(run.id, makeOutcomeLine(run.step, outcome, next));
          yield* store.put(next);
          touched.push(next);
        }),
    };
  });

type SyncState = Effect.Success<ReturnType<typeof readSync>>;

const isAnswer = (m: Event) => m.call?.verb === 'answer';
const isTold = (m: Event) => m.source !== undefined && !!m.comment?.id;

const writeRefusals = (s: SyncState, run: Run, comments: readonly Event[], why: string) =>
  Effect.forEach(comments.map(s.unmove), m =>
    Effect.gen(function* () {
      const under = m.comment?.path === undefined ? m.comment?.under : (m.comment.under ?? m.comment.id);
      const reply = {
        kind: 'comment',
        body: `agentgraph did not answer this: ${why}`,
        ...(under && { under }),
      } as const;
      const key = formatEventKey(m.issue, m);
      const op = getReplyKey(run.id, key, 'refuse');
      const posted = yield* writeOnce(run, m.issue, op, writeSubject(m.issue, reply), reply).pipe(
        useRunLink(run),
        Effect.catchTag('TrackerError', e => Effect.as(Effect.logWarning(`refusal for run ${run.id}`, e), undefined))
      );
      if (posted?.ok) yield* writeHandled(run, [key], why);
    })
  );

const asideStopped = 'Stopped after two tries. A new comment tries again.';

const runAsideOn = (
  s: SyncState,
  w: Workflow,
  run: Run,
  trace: readonly Trace[],
  comments: readonly Event[],
  pr: Parameters<typeof runAside>[4],
  wake: (r: Run, given: readonly Event[]) => Effect.Effect<Run, StoreError, Services>
) =>
  Effect.gen(function* () {
    const key = (m: Event) => formatEventKey(s.unmove(m).issue, m);
    const tries = (m: Event) =>
      isTold(m) ? trace.flatMap(t => ('tried' in t && t.tried.events.includes(key(m)) ? [t.tried] : [])) : [];
    const spent = comments.filter(m => tries(m).length >= 2);
    for (const m of spent) yield* writeRefusals(s, run, [m], `${tries(m).at(-1)!.why.split('\n')[0]} ${asideStopped}`);
    const given = comments.filter(m => !spent.includes(m));
    if (!given.length) return undefined;
    const events = given.map(key);
    const settled = yield* runAside(s.graph, w, run, given.map(s.unmove), pr, r => wake(r, given));
    if ('why' in settled) return yield* Effect.as(writeRefusals(s, run, given, settled.why), undefined);
    if (!('failed' in settled)) return yield* Effect.as(writeHandled(run, events), settled);
    yield* s.traceAsk(run, settled.failed);
    yield* s.store.trace(run.id, {
      at: new Date().toISOString(),
      step: run.step,
      tried: { events, why: settled.failed },
    });
    return settled;
  });

const answerDoneRun = (s: SyncState, w: Workflow, run: Run, trace: readonly Trace[], told: readonly Event[]) =>
  Effect.gen(function* () {
    const branch = formatRunBranch(w, run);
    const pr = branch === undefined ? undefined : findBranchPull(yield* findSubjects({ branch }), branch);
    yield* runAsideOn(s, w, run, trace, told, pr, (r, given) =>
      Effect.succeed({ ...r, replyTo: s.findReplyThreads(given) })
    );
    const left = findUnansweredCalls(run, yield* Stream.runCollect(s.store.read(run.id)));
    if (left.some(isAnswer)) return;
    const { pendingComments: _, ...rest } = (yield* s.store.get(run.id)) ?? run;
    yield* s.store.put(rest);
  });

const answerRuns = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, store, events, unmove, used, issues } = s;
    const due = (r: Run) => !isRunDone(r) || !!r.pendingComments;
    const answerRun = (id: string, ended = false) =>
      withLockedRun(id, run =>
        Effect.gen(function* () {
          if (!due(run) || (ended && !isRunDone(run))) return;
          const at = run.eventCursor ?? run.started;
          const n = readIssueNumber(run.subject);
          const w = graph.workflows[run.workflow];
          const trace = yield* Stream.runCollect(store.read(run.id));
          const queued = findUnansweredCalls(run, trace);
          const received = queued
            .filter(m => !events.some(e => e.source === m.source && e.id === m.id))
            .map(m => s.moveTo(m, n));
          yield* writeReceivedEvents(run, events.filter(m => isRunOn(run, m.issue)).map(unmove), undefined, trace);
          if (!w) return;
          if (isRunDone(run)) return yield* answerDoneRun(s, w, run, trace, received.filter(isAnswer));
          const step = w.steps.find(s => s.name === run.step);
          const human = step !== undefined && isHumanWaitStep(step);
          const question = trace.findLast(t => 'outcome' in t && t.outcome.kind === 'ask')?.at;
          const fresh = [...events, ...received].filter(
            m =>
              isRunOn(run, m.issue) &&
              (m.source === undefined ? m.at > at && s.isOwnedBy(run, m) : queued.some(q => q.id === m.id)) &&
              !used.has(m) &&
              (isParked(run) ? m.at > (findLastMove(trace) ?? at) : human || !isTold(m) || m.at > (question ?? at))
          );
          const cleared = yield* readClearingEvent(graph, w, run, fresh);
          const taken = (m: Event) => {
            const o = pickEventOutcome(graph, w, run, { runs: s.runs, cleared }, m);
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
          const wake = (r: Run, given: readonly Event[]) =>
            Effect.as(s.writeCallLine(run, m), makeRunWithFreshRound(w, { ...r, replyTo: s.findReplyThreads(given) }));
          const aside = asking && !(step.back && (!pr || m.source === 'run'));
          const settled = aside
            ? yield* runAsideOn(s, w, run, trace, took, pr, wake)
            : {
                run: yield* wake(run, took),
                ...(asking && { outcome: { kind: 'back', why: outcome.text } as const }),
              };
          const last = pickNewest(at, ...took.map(a => a.at))!;
          if (!settled) return yield* store.put({ ...((yield* store.get(run.id)) ?? run), eventCursor: last });
          if ('failed' in settled && took.every(isTold)) return;
          if ('failed' in settled) {
            const parked = { ...settled.run, waiting: { on: 'engine' }, retried: true } as const;
            return yield* store.put(
              run.retried ? yield* writeStatus(w, parked, graph) : { ...settled.run, retried: true }
            );
          }
          const next = transition(w, settled.run, settled.outcome ?? outcome);
          const moved = yield* readContinuedRun(
            { ...next, eventCursor: last, ...(isRunDone(next) && { ended: last }) },
            took.map(unmove)
          );
          yield* s.record(run, outcome, yield* writeMovedStatus(w, run, moved, graph));
          if (!aside) yield* writeTakenEvents(run, took);
        })
      );
    const ids = s.runs.filter(due).toSorted((a, b) => b.started.localeCompare(a.started));
    for (const { id } of ids) yield* answerRun(id);
    for (const { id } of ids.filter(r => !isRunDone(r))) yield* answerRun(id, true);
  });

const wakeParentRuns = ({ graph, runs, touched, all, record }: SyncState) =>
  Effect.gen(function* () {
    for (const before of runs.filter(r => r.status === 'waiting' && !touched.some(t => t.id === r.id)))
      yield* withLockedRun(before.id, parent =>
        Effect.gen(function* () {
          if (parent.status !== 'waiting') return;
          const w = graph.workflows[parent.workflow];
          const waited = parent.waiting && 'id' in parent.waiting && parent.waiting.id;
          const child = all.find(c => c.parent === parent.id && c.id === waited && c.status !== 'running');
          const due = !child && parent.waiting?.on === 'engine' && (yield* isEngineRetryDue(parent.id));
          if (!w || (!child && !due)) return;
          const outcome: Outcome = child
            ? { kind: 'answer', text: formatSettled(child) }
            : {
                kind: 'answer',
                text: 'Tried again after an engine error. Go on from where the run was.',
                retried: true,
              };
          const next = transition(w, parent, outcome);
          yield* record(parent, outcome, child ? next : yield* writeMovedStatus(w, parent, next, graph));
        })
      );
  });

const startWorkflowRun = (s: SyncState, w: Workflow, issue: number, at: string, m?: Event, restart?: string) =>
  Effect.gen(function* () {
    const { graph } = s;
    const { step, ...kept } = findResumedStart(s.all.map(s.current), w, issue, restart);
    const restarts = s.events.filter(n => {
      const t = n.issue === issue && pickVerbTarget(graph, s.runs, n, s.router);
      return restart !== undefined && !!t && !('why' in t) && t.verb === 'restart';
    });
    const restartedAt = pickNewest(...restarts.map(n => n.at));
    const begun = {
      ...begin(
        w,
        { ...makeRunStart(w, makeSubject(s.tracker, issue), at), ...kept },
        w.steps.find(s => s.name === step)
      ),
      ...s.supplied,
      ...(restartedAt && restartedAt > at && { eventCursor: restartedAt }),
      ...(m?.kind === 'comment' && { replyTo: s.findReplyThreads([m]) }),
    };
    const run = yield* startRun(begun, run =>
      Effect.andThen(
        writeReceivedEvents(run, m ? [s.unmove(m)] : [], run.started),
        Effect.flatMap(writeStatus(w, run, graph), r => (m ? Effect.as(s.writeCallLine(r, m), r) : Effect.succeed(r)))
      )
    );
    if (run) s.touched.push(run);
    return run;
  });

const startTriggeredRuns = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, runs, events, router } = s;
    const busy = runs.map(s.current).filter(r => !isRunDone(r));
    for (const m of events) {
      const target = pickVerbTarget(graph, runs, m, router);
      if (target && 'why' in target) continue;
      if (target && (['stop', 'cancel', 'resume'].includes(target.verb) || (target.verb === 'answer' && target.run)))
        continue;
      const restart = target?.verb === 'restart' ? (target.input.step ?? '') : undefined;
      const w = m.call !== undefined ? (target?.workflow ?? s.triggered[0]) : undefined;
      if (!w || m.comment?.edited || (s.used.has(m) && restart === undefined) || !m.trusted) continue;
      const old =
        restart === undefined &&
        runs.some(
          r => isRunOn(r, m.issue) && isDeliveredTo(graph, r.workflow, m) && m.at <= (r.eventCursor ?? r.started)
        );
      const held = busy.some(
        r =>
          isRunOn(r, m.issue) && (restart === undefined ? isDeliveredTo(graph, r.workflow, m) : r.workflow === w.name)
      );
      if (held || old) continue;
      const run = yield* startWorkflowRun(s, w, m.issue, m.at, m, restart);
      if (!run) continue;
      busy.push(run);
    }
  });

const startUnmarkedRun = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, only } = s;
    if (only === undefined || s.marked || s.runs.some(r => !isRunDone(r))) return;
    if (s.touched.some(r => isRunOn(r, only))) return;
    const [w = s.triggered[0], m] = yield* Effect.map(
      readSubject(only),
      t =>
        Object.values(graph.workflows).flatMap(w => {
          const m = w.on.issues?.label && findTrustedLabel(t.events, w.on.issues.label);
          return m ? [[w, m] as const] : [];
        })[0] ?? []
    );
    if (w) yield* startWorkflowRun(s, w, only, new Date().toISOString(), m);
  });

const followMovedBases = ({ graph, runs, current, issues, traceAsk }: SyncState) =>
  Effect.gen(function* () {
    for (const r of runs.map(current).filter(r => !isRunDone(r))) {
      const w = graph.workflows[r.workflow];
      if (!w) continue;
      yield* runFollow(w, r, issues, makeRunGraph(graph, r)).pipe(
        Effect.catch(e =>
          Effect.gen(function* () {
            yield* Effect.logError(`follow run ${r.id}`, e);
            if (e._tag === 'SandboxError') yield* traceAsk(r, formatFailure(e));
          })
        )
      );
    }
  });

const catchUpWaitingRuns = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, all, touched, issues, store } = s;
    const newest = (r: Run) =>
      ![...all, ...touched].some(o => isSameSubject(o, r) && o.workflow === r.workflow && o.started > r.started);
    const findCatchUp = (r: Run) => {
      if ((r.status !== 'waiting' && r.status !== 'done') || r.onto || isParked(r) || !newest(r)) return undefined;
      if (r.waiting && 'why' in r.waiting) return undefined;
      const w = graph.workflows[r.workflow];
      const pull = w && findRunPull(w, r, issues)?.pull;
      if (!w?.steps.some(isHumanWaitStep) || !pull || all.some(c => c.parent === r.id && !isRunDone(c)))
        return undefined;
      return { w, pull };
    };
    for (const before of s.runs.map(s.current).filter(findCatchUp))
      yield* withLockedRun(before.id, r =>
        Effect.gen(function* () {
          const found = findCatchUp(r);
          if (!found) return;
          const { w, pull } = found;
          if (r.status === 'waiting' && !w.steps.some(s => s.name === r.step))
            return yield* Effect.logWarning(`catch up run ${r.id}: step ${r.step} is no longer in ${w.name}`);
          const sandbox = yield* Sandbox;
          const base = yield* sandbox.readHead({ ref: pull.base });
          const head = yield* sandbox.readHead({ ref: pull.branch }).pipe(Effect.orElseSucceed(() => pull.head));
          const same = r.blocked?.base === base && r.blocked.head === head && r.blocked.graph === graph.sha;
          if (same && !r.blocked?.retry) return;
          const fresh = same ? {} : { retry: true as const };
          const { blocked: _, ...ready } = r;
          if (r.blocked) yield* store.put(ready);
          const caught = yield* runCatchUp(w, r, makeRunGraph(graph, r), pull).pipe(
            Effect.catch(e =>
              e._tag === 'StoreError'
                ? Effect.fail(e)
                : Effect.gen(function* () {
                    yield* s.traceAsk(r, `Catch-up failed: ${formatFailure(e)}`);
                    const moved = (yield* store.get(r.id))?.moved;
                    const own = moved?.onto !== r.moved?.onto ? moved?.head : undefined;
                    const blocked = { base, head: own ?? head, graph: graph.sha, ...fresh };
                    return { run: { ...ready, ...(moved && { moved }), blocked }, outcome: undefined };
                  })
            )
          );
          const next = caught?.outcome && transition(w, caught.run, caught.outcome);
          if (caught?.outcome && next) yield* s.record(caught.run, caught.outcome, yield* writeStatus(w, next, graph));
          else if (caught) yield* store.put(caught.run);
        })
      ).pipe(
        Effect.catch(e => (e._tag === 'StoreError' ? Effect.fail(e) : Effect.logError(`catch up run ${before.id}`, e)))
      );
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

const driveRunningRuns = (s: SyncState, listed: readonly Run[]) =>
  Effect.gen(function* () {
    const { graph, issues, store } = s;
    const live = listed.filter(r => r.status === 'running' && graph.workflows[r.workflow]);
    const holds = new Map(
      yield* Effect.forEach(live, r => Effect.map(findHold(graph, r, issues), why => [r.id, why] as const))
    );
    const hold = (r: Run) => holds.get(r.id);
    yield* Effect.forEach(
      live.filter(r => r.reason !== hold(r)),
      before =>
        withLockedRun(before.id, r =>
          Effect.gen(function* () {
            if (r.status !== 'running') return;
            const { reason: _, ...rest } = r;
            const why = hold(r);
            const next = { ...rest, ...(why && { reason: why }) };
            yield* store.put(next);
            yield* writeStatus(graph.workflows[r.workflow]!, next, graph);
          })
        )
    );
    const running = live.filter(r => !hold(r)).toSorted((a, b) => a.started.localeCompare(b.started));
    const driven = yield* runEach(s, running, r =>
      runSteps(graph.workflows[r.workflow]!, r, graph).pipe(Effect.catch(logged(r)))
    );
    return { running, driven };
  });

const writeUnsyncedStatus = ({ graph, touched }: SyncState, listed: readonly Run[], running: Run[]) =>
  Effect.forEach(
    listed.filter(
      r => r.statusUnsynced && graph.workflows[r.workflow] && ![...touched, ...running].some(l => l.id === r.id)
    ),
    before =>
      withLockedRun(before.id, r =>
        r.statusUnsynced ? writeStatus(graph.workflows[r.workflow]!, r, graph) : Effect.void
      )
  );

export const syncIssue = (
  graph: Graph,
  options?: Parameters<typeof readSync>[1]
): Effect.Effect<Run[], TrackerError | StoreError, Services> =>
  Effect.gen(function* () {
    const s = yield* readSync(graph, options);
    yield* answerRuns(s);
    yield* wakeParentRuns(s);
    if (options?.starts !== false) yield* Effect.all([startTriggeredRuns(s), startUnmarkedRun(s)]);
    yield* followMovedBases(s);
    yield* catchUpWaitingRuns(s);
    const listed = (yield* s.store.list()).filter(s.mine);
    const { running, driven } = yield* driveRunningRuns(s, listed);
    yield* writeUnsyncedStatus(s, listed, running);
    const pending = [...listed.filter(r => !driven.some(d => d.id === r.id)), ...driven].filter(r => r.pendingChecks);
    const ended = yield* runEach(s, pending, r => runEndChecks(s.graph, r.id));
    const moved = [...s.touched.filter(r => !driven.some(d => d.id === r.id)), ...driven];
    return [...moved.filter(r => !ended.some(e => e.id === r.id)), ...ended];
  });
