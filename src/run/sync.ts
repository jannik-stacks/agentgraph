import { Effect, Option, Schema, Stream } from 'effect';
import { formatEventLine } from '../context.ts';
import {
  findSubjects,
  FindWrite,
  readSubject,
  readSubjectEvents,
  currentRunLinkRef,
  runSubjectRequest,
  Subjects,
  writeSubject,
} from '../subjects.ts';
import {
  type Event,
  type VerbCall,
  findBranchPull,
  settledLookbackMs,
  isRunOn,
  makeSubject,
  readIssueNumber,
  isSameSubject,
} from '../event.ts';
import { PluginMetadata } from '../meta.ts';
import { type Graph, makeRunGraph } from '../folder.ts';
import { Sandbox } from '../sandbox.ts';
import { Store, readLockedRun } from '../store.ts';
import { getSha } from '../hash.ts';
import { makeOutcomeLine } from '../trace.ts';
import {
  begin,
  findTrustedLabel,
  makeRunWithFreshRound,
  transition,
  type Workflow,
  isHumanWaitStep,
  isRunDone,
  formatParagraphs,
} from '../workflow.ts';
import {
  findTriggerCalls,
  isCommand,
  isParked,
  makeCallEvent,
  formatRefusal,
  makeEventWithCall,
  mergeOutcomes,
  pickVerbTarget,
  isRemark,
} from '../verbs.ts';
import { type Services, formatFailure } from './execute.ts';
import {
  isInScope,
  findTriggerColumns,
  makeColumnTrust,
  isRetro,
  findSettledRuns,
  findRouter,
  pickNewest,
  isDeliveredTo,
  readContinuedRun,
  pickEventOutcome,
  findCallEvents,
  readHookMoves,
  writeReceivedEvents,
  runHooks,
  pickOwnerRun,
  formatEventKey,
  readPending,
  writeOwned,
  getReplyKey,
  isAnsweredBy,
  writeHandled,
  engineRetry,
} from './events.ts';
import { writeMovedStatus, writeStatus, runEndChecks, writeOnce, useRunLink } from './settle.ts';
import { formatSettled, makeRunStart, queueVerbCall, startRun } from './start.ts';
import { runAside, runAsideHooks } from './aside.ts';
import { runCatchUp, runFollow } from './pull/follow.ts';
import { findHold, findRunPull, formatRunBranch } from './pull/branch.ts';
import { runSteps } from './steps.ts';
import { type Outcome, type Run, type StoreError, type Trace, TrackerError } from '../types.ts';

export const parseRunMeta = (meta: Run['meta']) =>
  Schema.decodeUnknownEffect(Schema.UndefinedOr(PluginMetadata))(meta).pipe(
    Effect.map(decoded => (decoded ? { meta: decoded } : {})),
    Effect.mapError(() => new TrackerError({ message: 'invalid run metadata' }))
  );

const feedback = (m: Event) =>
  m.trusted &&
  !m.comment?.edited &&
  (m.kind === 'comment' ||
    m.kind === 'changes_requested' ||
    m.kind === 'commit' ||
    (m.kind === 'approved' && !!m.comment?.body.trim())) &&
  (!isCommand(m) || !!(m.call?.input.text ?? m.call?.input.why));

export const issueDebounceMs = 30_000;

const logged = (r: Run) => (e: StoreError) => Effect.as(Effect.logError(`run ${r.id}`, e), r);

const findLastMove = (trace: readonly Trace[]) =>
  trace.findLast(t => !['call', 'event', 'inputs', 'owned', 'tried', 'handled'].some(k => k in t))?.at;

const isEngineRetryDue = (id: string) =>
  Effect.map(
    Effect.flatMap(Store, s => Stream.runCollect(s.read(id))),
    trace => {
      const tries = trace.filter(t => 'outcome' in t && t.outcome.kind === 'answer' && t.outcome.text === engineRetry);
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
    debounce?: number;
    meta?: Run['meta'];
    fork?: DriveFork | undefined;
    defer?: (issue: number) => void;
    calls?: readonly VerbCall[];
    starts?: boolean;
  } = {}
) =>
  Effect.gen(function* () {
    const { issue: only, marked = false, debounce = 0, meta, fork, defer, calls = [] } = options;
    const supplied = yield* parseRunMeta(meta);
    const store = yield* Store;
    const { tracker } = yield* Subjects;
    const mine = (r: Pick<Run, 'subject'>) => isRunOn(r, only);
    const all = yield* store.list();
    const runs = all.filter(mine).filter(r => !isRetro(graph, r) || isParked(r));
    const waiting = runs.filter(r => !isRunDone(r)).map(r => r.eventCursor ?? r.started);
    const cursor = [pickNewest(...runs.map(r => r.started)), ...waiting].toSorted()[0] ?? '';
    const issues = yield* findSubjects({ state: 'open' });
    const recorded = yield* Effect.forEach(
      runs.filter(r => !isRunDone(r) || (r.ended ?? '') >= cursor),
      r => Effect.map(Stream.runCollect(store.read(r.id)), trace => findCallEvents(trace, 'cli'))
    );
    const latest = [
      ...(yield* readSubjectEvents(cursor && new Date(Date.parse(cursor) - 1).toISOString(), findTriggerColumns(graph)))
        .map(makeColumnTrust(graph))
        .map(m => makeEventWithCall(graph, m)),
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
          !isRetro(graph, r) &&
          findRunPull(graph.workflows[r.workflow], r, pulls)?.number === m.issue
      );
      return r ? moveTo(m, readIssueNumber(r.subject)) : m;
    };
    const young = (issue: number) =>
      debounce > 0 &&
      latest.some(
        m => (m.issue === issue || onRun(m).issue === issue) && m.trusted && Date.now() - Date.parse(m.at) < debounce
      );
    if (only !== undefined && young(only)) defer?.(only);
    const touched: Run[] = [];
    const delivered = new Set<string>();
    const isOwnedBy = (run: Run, m: Event) => {
      const on = origin.get(m) ?? m.issue;
      if (isRunOn(run, on) && !isRemark(m)) return true;
      const branch = [...issues, ...shut].find(t => t.number === on)?.pull?.branch;
      const owner = pickOwnerRun(graph, all, { ...m, issue: on }, branch);
      if (owner || isRemark(m)) return owner?.id === run.id;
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
      young,
      defer,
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
            id: m.id,
            ...((c?.path ?? c?.under) !== undefined && { under: c!.under ?? c!.id }),
          };
        });
        return places.filter((s, i) => places.findIndex(t => t.id === s.id && t.issue === s.issue) === i);
      },
      writeCallLine: (run: Run, m: Event) => {
        const call = calls.find(c => c.id === m.id);
        return call ? queueVerbCall(run, call, supplied.meta) : Effect.void;
      },
      deliver: (run: Run, ms: readonly Event[]) =>
        Effect.suspend(() => {
          const given = ms.map(unmove).filter(m => !delivered.has(formatEventKey(m.issue, m)));
          for (const m of given) delivered.add(formatEventKey(m.issue, m));
          return given.length ? runHooks(graph, run, 'delivery', { events: given }) : Effect.succeed(run);
        }),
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

const readBatch = (s: SyncState, run: Run, pending: ReturnType<typeof readPending>) =>
  Effect.gen(function* () {
    const keys = pending.map(p => p.key);
    const threads = yield* Effect.forEach([...new Set(keys.map(k => Number(k.split(':')[0])))], n => readSubject(n));
    const found = threads
      .flatMap(t => t.events)
      .map(makeColumnTrust(s.graph))
      .map(m => makeEventWithCall(s.graph, m))
      .filter(m => keys.includes(formatEventKey(m.issue, m)))
      .toSorted((a, b) => a.at.localeCompare(b.at));
    const gone = keys.filter(k => !found.some(m => formatEventKey(m.issue, m) === k));
    yield* writeHandled(run, gone, 'gone');
    return found;
  });

const writeRefusals = (s: SyncState, run: Run, comments: readonly Event[], why: string) =>
  Effect.forEach(comments.map(s.unmove), m =>
    Effect.gen(function* () {
      const c = m.kind === 'comment' ? m.comment : undefined;
      const reply = {
        kind: 'comment',
        body: `agentgraph did not answer this: ${why}`,
        ...(c?.path !== undefined && { under: c.under ?? c.id }),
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
  pending: ReturnType<typeof readPending>,
  comments: readonly Event[],
  pr: Parameters<typeof runAside>[5],
  wake: (r: Run, given: readonly Event[]) => Effect.Effect<Run, StoreError, Services>
) =>
  Effect.gen(function* () {
    const tries = (m: Event) => pending.find(p => p.key === formatEventKey(s.unmove(m).issue, m))?.tries ?? [];
    const spent = comments.filter(m => tries(m).length >= 2);
    for (const m of spent) yield* writeRefusals(s, run, [m], `${tries(m).at(-1)!.why.split('\n')[0]} ${asideStopped}`);
    const given = comments.filter(m => !spent.includes(m));
    if (!given.length) return undefined;
    const admitted = yield* runAsideHooks(w, run, makeRunGraph(s.graph, run));
    if ('why' in admitted) return yield* Effect.as(writeRefusals(s, run, given, admitted.why), undefined);
    const woken = yield* wake(admitted.run, given);
    const events = given.map(m => formatEventKey(s.unmove(m).issue, m));
    return yield* runAside(w, admitted.found, woken, makeRunGraph(s.graph, woken), given.map(s.unmove), pr).pipe(
      Effect.tap(() => writeHandled(run, events)),
      Effect.catch(e =>
        Effect.gen(function* () {
          if (e._tag === 'StoreError') return yield* e;
          if (e._tag === 'SessionStop' && e.reason === 'budget')
            return yield* Effect.as(writeRefusals(s, run, given, e.detail ?? e.reason), undefined);
          yield* Effect.logError(`aside of run ${run.id}`, e);
          const why = formatFailure(e);
          yield* s.traceAsk(run, why);
          yield* s.store.trace(run.id, { at: new Date().toISOString(), step: run.step, tried: { events, why } });
          s.defer?.(readIssueNumber(run.subject));
          return { run: woken, failed: e._tag };
        })
      )
    );
  });

const deliverEventsToWaitingRuns = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, store, events, unmove, young, used, issues } = s;
    const key = (m: Event) => formatEventKey(unmove(m).issue, m);
    const order = (a: Run, b: Run) => +isRetro(graph, a) - +isRetro(graph, b) || b.started.localeCompare(a.started);
    for (const { id } of s.runs.filter(r => !isRunDone(r)).toSorted(order))
      yield* withLockedRun(id, run =>
        Effect.gen(function* () {
          if (isRunDone(run)) return;
          const at = run.eventCursor ?? run.started;
          const n = readIssueNumber(run.subject);
          const w = graph.workflows[run.workflow];
          const owned = events.filter(m => isRunOn(run, m.issue) && isRemark(m) && s.isOwnedBy(run, m));
          for (const m of owned) used.add(m);
          const trace = yield* writeOwned(run, yield* Stream.runCollect(store.read(run.id)), owned.map(unmove));
          const received = findCallEvents(trace)
            .filter(m => !events.some(e => e.source === m.source && e.id === m.id))
            .map(m => s.moveTo(m, n));
          yield* writeReceivedEvents(run, events.filter(m => isRunOn(run, m.issue)).map(unmove), undefined, trace);
          if (!w || young(n)) return;
          const step = w.steps.find(s => s.name === run.step);
          const human = step !== undefined && isHumanWaitStep(step);
          const waits = run.status === 'waiting' && (isParked(run) || !run.waiting || human);
          const question = trace.findLast(t => 'outcome' in t && t.outcome.kind === 'ask')?.at;
          const pending = readPending(run, trace);
          const comments = waits ? yield* readBatch(s, run, pending) : [];
          const fresh = [
            ...[...events, ...received].filter(
              m =>
                isRunOn(run, m.issue) &&
                m.at > at &&
                !isRemark(m) &&
                (received.includes(m) || s.isOwnedBy(run, m)) &&
                !used.has(m)
            ),
            ...comments.map(m => (m.issue === n ? m : s.moveTo(m, n))),
          ].filter(m =>
            isParked(run)
              ? m.at > (findLastMove(trace) ?? at)
              : human || !isRemark(m) || (m.comment?.at ?? m.at) > (question ?? at)
          );
          const moves = yield* readHookMoves(graph, w, run, fresh, trace);
          const taken = (m: Event, lined: Event[] = []) => {
            const o = pickEventOutcome(graph, w, run, { runs: s.runs, ...moves }, m, lined);
            return o && (o.kind === 'stop' || run.status !== 'running') ? o : undefined;
          };
          const answers = fresh.filter(m => taken(m));
          const m =
            answers.find(m => m.kind === 'merged') ?? answers.find(a => taken(a)!.kind !== 'answer') ?? answers[0];
          if (!m) return;
          const took = taken(m)!.kind !== 'answer' ? [m] : answers;
          for (const a of took) used.add(a);
          const lined = events.filter(l => isRunOn(run, l.issue) && l.at > at && unmove(l).issue === unmove(m).issue);
          const outcome = mergeOutcomes([m, ...took.filter(a => a !== m)].map(a => taken(a, a === m ? lined : [])!))!;
          const asking = outcome.kind === 'answer' && step !== undefined && isHumanWaitStep(step);
          const pr = findRunPull(w, run, issues);
          const wake = (r: Run, given: readonly Event[]) =>
            Effect.gen(function* () {
              const delivered = yield* s.deliver(r, given);
              yield* s.writeCallLine(run, m);
              return makeRunWithFreshRound(w, { ...delivered, replyTo: s.findReplyThreads(given) });
            });
          const aside = asking && !(step.back && (!pr || m.source === 'run'));
          const settled = aside
            ? yield* runAsideOn(s, w, run, pending, took, pr, wake)
            : {
                run: yield* wake(run, took),
                ...(asking && { outcome: { kind: 'back', why: outcome.text } as const }),
              };
          const last = pickNewest(at, ...took.map(a => a.at))!;
          if (!settled) return yield* store.put({ ...((yield* store.get(run.id)) ?? run), eventCursor: last });
          if ('failed' in settled && took.every(isRemark)) return;
          if ('failed' in settled) {
            const parked = { ...settled.run, waiting: { on: 'engine', error: settled.failed }, retried: true } as const;
            return yield* store.put(
              run.retried ? yield* writeStatus(w, parked, graph) : { ...settled.run, retried: true }
            );
          }
          const next = transition(w, settled.run, settled.outcome ?? outcome);
          const moved = yield* readContinuedRun({ ...next, eventCursor: last, ended: last }, took.map(unmove));
          yield* s.record(run, outcome, yield* writeMovedStatus(w, run, moved, graph));
          const closed = (aside ? [] : took).filter(isRemark).map(key);
          if (outcome.kind === 'answer' || !isRunDone(next)) yield* writeHandled(run, closed);
        })
      );
  });

const answerEndedRuns = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, store, all } = s;
    const recent = new Date(Date.now() - settledLookbackMs).toISOString();
    const isFresh = (w: Workflow, run: Run) => (m: Event) =>
      isRemark(m) && m.at >= recent && isAnsweredBy(w, run, { at: m.comment?.at ?? m.at });
    const isDue = (run: Run) => {
      const w = graph.workflows[run.workflow];
      return !!w && isRunDone(run) && (!!run.pendingComments || s.latest.some(isFresh(w, run)));
    };
    for (const before of s.runs.map(s.current).filter(r => r.workflow !== s.router && !isRetro(graph, r) && isDue(r)))
      yield* withLockedRun(before.id, run =>
        Effect.gen(function* () {
          const w = graph.workflows[run.workflow];
          const n = readIssueNumber(run.subject);
          if (!w || !isDue(run)) return;
          const fresh = isFresh(w, run);
          const branch = formatRunBranch(w, run);
          const pulls =
            branch === undefined ? [] : (yield* findSubjects({ branch })).filter(t => t.pull?.branch === branch);
          const places = new Set([n, ...pulls.map(t => t.number)]);
          const own = s.latest.some(m => fresh(m) && m.issue === n) ? [yield* readSubject(n)] : [];
          const owner = (m: Event) =>
            pickOwnerRun(graph, all, m, [...pulls, ...own].find(t => t.number === m.issue)?.pull?.branch);
          const owned = s.latest.filter(m => fresh(m) && places.has(m.issue) && owner(m)?.id === run.id);
          const pending = readPending(run, yield* writeOwned(run, yield* Stream.runCollect(store.read(run.id)), owned));
          const flag = (left: boolean) =>
            Effect.gen(function* () {
              const { pendingComments, ...rest } = (yield* store.get(run.id)) ?? run;
              const next: Run = { ...rest, ...(left && { pendingComments: true }) };
              if (left !== !!pendingComments) yield* store.put(next);
              return next;
            });
          const marked = yield* flag(pending.length > 0);
          if (pending.length && (s.young(n) || pulls.some(t => s.young(t.number)))) return s.defer?.(n);
          const comments = yield* readBatch(s, run, pending);
          const on = comments.findLast(m => m.issue !== n)?.issue;
          const near = pulls.filter(t => t.number === (on ?? t.number));
          const pr = findBranchPull(near, branch);
          yield* runAsideOn(s, w, marked, pending, comments, pr, (r, given) =>
            Effect.succeed({ ...r, replyTo: s.findReplyThreads(given) })
          );
          yield* flag(readPending(run, yield* Stream.runCollect(store.read(run.id))).length > 0);
        })
      );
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
          const outcome: Outcome = { kind: 'answer', text: child ? formatSettled(child) : engineRetry };
          const next = transition(w, parent, outcome);
          yield* record(parent, outcome, child ? next : yield* writeMovedStatus(w, parent, next, graph));
        })
      );
  });

const startWorkflowRun = (s: SyncState, w: Workflow, issue: number, at: string, m?: Event, restart?: string) =>
  Effect.gen(function* () {
    const { graph } = s;
    const last = s.all
      .filter(r => isRunOn(r, issue) && r.workflow === w.name)
      .map(s.current)
      .sort((a, b) => a.started.localeCompare(b.started))
      .at(-1);
    const from = restart ?? (last?.status === 'stopped' && last.retried ? last.step : undefined);
    const step = w.steps.find(s => s.name === from);
    const restarts = s.events.filter(n => {
      const t = n.issue === issue && pickVerbTarget(graph, s.runs, n, s.router);
      return restart !== undefined && !!t && !('why' in t) && t.verb === 'restart';
    });
    const restartedAt = pickNewest(...restarts.map(n => n.at));
    const begun = {
      ...begin(
        w,
        {
          ...makeRunStart(w, makeSubject(s.tracker, issue), at),
          ...(from !== undefined && last?.reported && { reported: last.reported }),
        },
        step
      ),
      ...s.supplied,
      ...(restartedAt && restartedAt > at && { eventCursor: restartedAt }),
      ...(m?.kind === 'comment' && { replyTo: s.findReplyThreads([m]) }),
      ...(from !== undefined && last?.answers && { answers: last.answers }),
    };
    const run = yield* startRun(begun, run =>
      Effect.andThen(
        writeReceivedEvents(run, m ? [s.unmove(m)] : [], run.started),
        Effect.flatMap(writeStatus(w, run, graph), r =>
          m ? Effect.tap(s.deliver(r, [m]), () => s.writeCallLine(r, m)) : Effect.succeed(r)
        )
      )
    );
    if (run) s.touched.push(run);
    return run;
  });

const refuseCommand = ({ graph, store, unmove }: SyncState, m: Event, why: string) =>
  Effect.gen(function* () {
    const body = formatRefusal(graph, m, why);
    if (body === undefined) return;
    const issue = unmove(m).issue;
    const key = getSha(JSON.stringify(['refuse', issue, m.comment?.id, m.at, m.comment?.body]));
    if (!(yield* Effect.isSuccess(store.lock(`refuse-${key}`)))) return;
    const reply = { kind: 'comment', body } as const;
    if (yield* runSubjectRequest(FindWrite, issue, { proposal: reply }, key)) return;
    yield* Effect.updateService(writeSubject(issue, reply), currentRunLinkRef, () => ({
      run: '',
      step: '',
      operation: key,
    }));
  }).pipe(
    Effect.scoped,
    Effect.catchTag('TrackerError', e => Effect.logWarning(`reply on #${m.issue}`, e))
  );

const startTriggeredRuns = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, runs, events, router } = s;
    const busy = runs.map(s.current).filter(r => !isRunDone(r) && !isRetro(graph, r));
    const open = new Set(s.issues.filter(t => isInScope(graph, t)).map(t => t.number));
    for (const m of events) {
      const target = pickVerbTarget(graph, runs, m, router);
      if (target && 'why' in target) {
        if (m.trusted) yield* refuseCommand(s, m, target.why);
        continue;
      }
      if (target && (['stop', 'cancel', 'resume'].includes(target.verb) || (target.verb === 'answer' && target.run)))
        continue;
      const relabelled = events.some(
        n =>
          n.issue === m.issue &&
          n.label === m.label &&
          (n.at > m.at || (m.kind === 'reopened' && n.at === m.at)) &&
          (n.kind === 'label' || n.kind === 'unlabel')
      );
      const sourced = Object.values(graph.workflows).find(w =>
        findTriggerCalls(graph, w, m).some(c => c.verb === 'start' && c.source.trusted)
      );
      const restart = target?.verb === 'restart' ? (target.input.step ?? '') : undefined;
      const w = relabelled
        ? undefined
        : (sourced ?? (m.call !== undefined ? (target?.workflow ?? s.triggered[0]) : undefined));
      if (!w || m.comment?.edited || (s.used.has(m) && restart === undefined) || !(sourced || m.trusted)) continue;
      if (s.young(m.issue)) continue;
      if (!open.has(m.issue) && (m.kind !== 'comment' || !isInScope(graph, yield* readSubject(m.issue)))) continue;
      const old =
        restart === undefined &&
        runs.some(
          r =>
            isRunOn(r, m.issue) &&
            isDeliveredTo(graph, r.workflow, m) &&
            (m.at <= (r.eventCursor ?? r.started) ||
              (sourced && !m.trigger && r.workflow === w.name && Date.parse(m.at) <= Date.parse(r.ended ?? '')))
        );
      const held = busy.some(
        r =>
          isRunOn(r, m.issue) &&
          (restart === undefined
            ? isDeliveredTo(graph, r.workflow, m) && !(sourced && r.started === m.at)
            : r.workflow === w.name)
      );
      if (held || old) continue;
      const run = yield* startWorkflowRun(s, w, m.issue, m.at, m, restart);
      if (!run) continue;
      busy.push(run);
      const mark = w.on.issues?.label;
      if (mark !== undefined && sourced && m.label === undefined)
        yield* writeSubject(m.issue, { kind: 'label', add: [mark] }).pipe(
          Effect.flatMap(applied => s.store.trace(run.id, { at: new Date().toISOString(), step: run.step, applied })),
          Effect.catchTag('TrackerError', e => Effect.logWarning(`label for run ${run.id}`, e))
        );
    }
  });

const startUnmarkedRun = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, only } = s;
    if (only === undefined || s.marked || s.runs.some(r => !isRunDone(r) && !isRetro(graph, r))) return;
    if (s.touched.some(r => isRunOn(r, only))) return;
    const w =
      s.triggered[0] ??
      (yield* Effect.map(readSubject(only), t =>
        Object.values(graph.workflows).find(w => w.on.issues?.label && findTrustedLabel(t.events, w.on.issues.label))
      ));
    const issue = s.issues.find(t => t.number === only);
    if (w && isInScope(graph, issue)) yield* startWorkflowRun(s, w, only, new Date().toISOString());
  });

const startFeedbackRuns = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, all, runs, touched, mine } = s;
    const pulls = new Map<number, number | undefined>();
    const workedOn = (m: Event) =>
      Effect.gen(function* () {
        if (all.some(r => isRunOn(r, m.issue) && !isRetro(graph, r))) return m.issue;
        if (s.issues.some(t => t.number === m.issue)) return undefined;
        if (!pulls.has(m.issue)) {
          const branch = Option.getOrUndefined(yield* Effect.option(readSubject(m.issue)))?.pull?.branch;
          const by = all.find(r => {
            const w = graph.workflows[r.workflow];
            return !isRetro(graph, r) && w?.branch !== undefined && branch === formatRunBranch(w, r);
          });
          pulls.set(m.issue, by && readIssueNumber(by.subject));
        }
        return pulls.get(m.issue);
      });
    for (const w of Object.values(graph.workflows).filter(w => w.on.feedback)) {
      const eventsByIssue = new Map<number, Event[]>();
      for (const m of s.latest.map(s.onRun).filter(m => {
        const t = pickVerbTarget(graph, runs, m, s.router);
        return feedback(m) && !(t && ('why' in t || (t.verb === 'stop' && t.run)));
      })) {
        const issue = yield* workedOn(m);
        if (issue !== undefined && (s.only === undefined || issue === s.only))
          eventsByIssue.set(issue, [...(eventsByIssue.get(issue) ?? []), m]);
      }
      const ends = findSettledRuns(graph, w, all).filter(mine);
      for (const issue of new Set([...eventsByIssue.keys(), ...ends.map(r => readIssueNumber(r.subject))])) {
        const before = all.filter(r => isRunOn(r, issue) && r.workflow === w.name);
        if (s.young(issue)) continue;
        const first = all
          .filter(r => isRunOn(r, issue) && !isRetro(graph, r))
          .map(r => r.started)
          .sort()[0];
        const since = pickNewest(first, ...before.map(r => r.started))!;
        const fresh = (eventsByIssue.get(issue) ?? []).filter(
          m => m.at > since && !touched.some(r => isRunOn(r, issue) && r.workflow === w.name && r.eventCursor === m.at)
        );
        const ended = ends.filter(r => isRunOn(r, issue));
        if (fresh.length + ended.length === 0) continue;
        const at = pickNewest(...fresh.map(m => m.at), ...ended.map(r => r.ended))!;
        const begun: Run = {
          ...begin(w, makeRunStart(w, makeSubject(s.tracker, issue), at)),
          feedback: formatParagraphs([
            fresh.length > 0 && `## What a person said or pushed\n\n${fresh.map(formatEventLine).join('\n\n')}`,
            ended.length > 0 &&
              `## How the runs ended\n\n${ended.map(r => `${r.id}: ${formatSettled(r)}`).join('\n\n')}`,
          ]),
        };
        const run = yield* startRun(begun, r =>
          Effect.andThen(writeReceivedEvents(r, fresh.map(s.unmove), r.started), s.deliver(r, fresh))
        );
        if (run) touched.push(run);
      }
    }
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
          const base = yield* sandbox.readHead(pull.base);
          const head = yield* sandbox.readHead(pull.branch).pipe(Effect.orElseSucceed(() => pull.head));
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
    yield* deliverEventsToWaitingRuns(s);
    yield* answerEndedRuns(s);
    yield* wakeParentRuns(s);
    if (options?.starts !== false)
      yield* Effect.all([startTriggeredRuns(s), startUnmarkedRun(s), startFeedbackRuns(s)]);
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
