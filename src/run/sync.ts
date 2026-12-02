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
  findOpenBatch,
  readHandled,
  findAnswerer,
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

const findLastMove = (trace: Trace[]) => trace.findLast(t => !['call', 'event', 'inputs'].some(k => k in t))?.at;

const isEngineRetryDue = (id: string) =>
  Effect.map(
    Effect.flatMap(Store, s => Stream.runCollect(s.read(id))),
    trace => {
      const tries = trace.filter(t => 'outcome' in t && t.outcome.kind === 'answer' && t.outcome.text === engineRetry);
      const last = findLastMove(trace);
      const exhausted = (findOpenBatch(trace)?.tries ?? 0) >= 2;
      return !exhausted && tries.length < 5 && (!last || Date.now() - Date.parse(last) >= 600_000 * 2 ** tries.length);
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
    const isOwnedBy = (run: Run, m: Event) => {
      const on = origin.get(m) ?? m.issue;
      if (isRunOn(run, on) && !isRemark(m)) return true;
      const branch = [...issues, ...shut].find(t => t.number === on)?.pull?.branch;
      const owner = pickOwnerRun(graph, all, { issue: on }, branch);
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
      young,
      defer,
      isOwnedBy,
      touched,
      events: latest.map(onRun).filter(m => only === undefined || m.issue === only),
      triggered: Object.values(graph.workflows).filter(w => w.on.issue_comment),
      router: findRouter(graph)?.name,
      used: new Set<Event>(),
      traceAsk: (r: Run, question: string) => store.trace(r.id, makeOutcomeLine(r.step, { kind: 'ask', question }, r)),
      findReplyThreads: (ms: Event[]): NonNullable<Run['replyTo']> => {
        const places = ms.map(m => {
          const c = m.kind === 'comment' ? m.comment : undefined;
          return {
            issue: origin.get(m) ?? m.issue,
            id: m.id,
            ...((c?.path ?? c?.under) !== undefined && { under: c!.under ?? c!.id }),
          };
        });
        return places.filter((s, i) => places.findIndex(t => t.id === s.id) === i);
      },
      writeCallLine: (run: Run, m: Event) => {
        const call = calls.find(c => c.id === m.id);
        return call ? queueVerbCall(run, call, supplied.meta) : Effect.void;
      },
      runBatchAside: (
        w: Workflow,
        run: Run,
        keys: readonly string[],
        comments: readonly Event[],
        pr?: Parameters<typeof runAside>[4]
      ) =>
        Effect.andThen(
          store.trace(run.id, { at: new Date().toISOString(), step: run.step, batch: { events: [...keys] } }),
          runAside(w, run, makeRunGraph(graph, run), comments, pr, getSha(keys.join('\n')))
        ),
      deliver: (run: Run, ms: Event[]) => runHooks(graph, run, 'delivery', { events: ms.map(unmove) }),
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

const readBatch = ({ graph }: SyncState, keys: readonly string[]) =>
  Effect.map(
    Effect.forEach([...new Set(keys.map(k => Number(k.split('#')[0])))], n => readSubject(n)),
    threads =>
      threads
        .flatMap(t => t.events)
        .map(makeColumnTrust(graph))
        .map(m => makeEventWithCall(graph, m))
        .filter(m => keys.includes(formatEventKey(m.issue, m)))
        .toSorted((a, b) => a.at.localeCompare(b.at))
  );

const writeRefusal = (s: SyncState, run: Run, comments: readonly Event[], why: string, closes?: readonly string[]) =>
  Effect.gen(function* () {
    if (closes)
      yield* s.store.trace(run.id, {
        at: new Date().toISOString(),
        step: run.step,
        handled: { events: [...closes], why },
      });
    const m = s.unmove(comments.at(-1)!);
    const c = m.kind === 'comment' ? m.comment : undefined;
    const reply = {
      kind: 'comment',
      body: `agentgraph did not answer this: ${why}`,
      ...(c?.path !== undefined && { under: c.under ?? c.id }),
    } as const;
    const keys = comments.map(a => formatEventKey(s.unmove(a).issue, a));
    const key = getSha(JSON.stringify([run.id, 'refuse', closes ? 'refused' : 'tries', keys]));
    yield* writeOnce(run, m.issue, key, writeSubject(m.issue, reply), reply).pipe(
      useRunLink(run),
      Effect.catchTag('TrackerError', e => Effect.logWarning(`refusal for run ${run.id}`, e))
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
          const trace = yield* Stream.runCollect(store.read(run.id));
          const handled = readHandled(trace);
          const open = findOpenBatch(trace);
          const received = findCallEvents(trace)
            .filter(m => !events.some(e => e.source === m.source && e.id === m.id))
            .map(m => s.moveTo(m, n));
          yield* writeReceivedEvents(run, events.filter(m => isRunOn(run, m.issue)).map(unmove), undefined, trace);
          if (!w || young(n)) return;
          const fresh = [...events, ...received].filter(
            m =>
              isRunOn(run, m.issue) &&
              (m.at > at || (m.at === at && m.kind === 'comment' && isRemark(m))) &&
              !handled.has(key(m)) &&
              (received.includes(m) || s.isOwnedBy(run, m)) &&
              (!isParked(run) || m.at > (findLastMove(trace) ?? at)) &&
              !used.has(m)
          );
          const moves = yield* readHookMoves(graph, w, run, fresh, trace);
          const taken = (m: Event, lined: Event[] = []) => {
            const o = pickEventOutcome(graph, w, run, { runs: s.runs, ...moves }, m, lined);
            return o && (o.kind === 'stop' || run.status !== 'running') ? o : undefined;
          };
          const answers = fresh.filter(m => taken(m));
          const first =
            answers.find(m => m.kind === 'merged') ?? answers.find(a => taken(a)!.kind !== 'answer') ?? answers[0];
          if (!first) return;
          const retry =
            open && taken(first)!.kind === 'answer'
              ? (yield* readBatch(s, open.events)).map(m => (m.issue === n ? m : s.moveTo(m, n))).filter(a => taken(a))
              : [];
          const m = retry[0] ?? first;
          const took = taken(m)!.kind !== 'answer' ? [m] : retry.length ? retry : answers;
          const tookKeys = took === retry ? open!.events : took.map(key);
          for (const a of [...took, ...answers.filter(a => tookKeys.includes(key(a)))]) used.add(a);
          const lined = events.filter(l => isRunOn(run, l.issue) && l.at > at && unmove(l).issue === unmove(m).issue);
          const outcome = mergeOutcomes([m, ...took.filter(a => a !== m)].map(a => taken(a, a === m ? lined : [])!))!;
          const step = w.steps.find(s => s.name === run.step);
          const asking = outcome.kind === 'answer' && step !== undefined && isHumanWaitStep(step);
          const pr = findRunPull(w, run, issues);
          const aside = asking && !(step.back && (!pr || m.source === 'run'));
          const tries = (took === retry ? open!.tries : 0) + 1;
          if (aside && tries > 2 * (1 + answers.filter(a => !open?.events.includes(key(a))).length)) return;
          const admitted = aside ? yield* runAsideHooks(w, run, makeRunGraph(graph, run)) : { run, why: undefined };
          if (admitted.why) return yield* writeRefusal(s, run, took, admitted.why, tookKeys);
          const delivered = yield* s.deliver(admitted.run, took);
          yield* s.writeCallLine(run, m);
          const woken = makeRunWithFreshRound(w, {
            ...delivered,
            replyTo: s.findReplyThreads([m, ...took.filter(a => a !== m)]),
          });
          const settled: { run: Run; outcome?: Outcome; again?: boolean } | undefined = !asking
            ? undefined
            : yield* (
                aside
                  ? s.runBatchAside(w, woken, tookKeys, took.map(unmove), pr)
                  : Effect.succeed({ run: woken, outcome: { kind: 'back', why: outcome.text } as const })
              ).pipe(
                Effect.catch(e =>
                  Effect.gen(function* () {
                    yield* Effect.logError(`aside of run ${run.id}`, e);
                    if (e._tag === 'StoreError') return yield* e;
                    yield* s.traceAsk(run, formatFailure(e));
                    const retried = { ...woken, waiting: { on: 'engine', error: e._tag }, retried: true } as const;
                    return {
                      run:
                        tries === 2 ? yield* writeStatus(w, retried, graph) : { ...delivered, retried: true as const },
                      again: true,
                    };
                  })
                )
              );
          if (settled?.again) {
            yield* store.put(settled.run);
            return;
          }
          const next = transition(w, settled?.run ?? woken, settled?.outcome ?? outcome);
          const done = isRunDone(next);
          const consumed = outcome.kind === 'answer' || !done ? tookKeys : [];
          const remarks = [
            ...answers,
            ...events.filter(e => isRunOn(run, e.issue) && e.at > at),
            ...s.latest.filter(e => e.issue === unmove(m).issue && e.at > at),
          ]
            .filter(e => isRemark(e) && (done || e.kind === 'comment') && !consumed.includes(key(e)))
            .map(e => e.at);
          const last = pickNewest(at, ...took.map(a => a.at).filter(t => remarks.every(r => t < r)))!;
          const moved = yield* readContinuedRun({ ...next, eventCursor: last, ended: last }, took.map(unmove));
          if (consumed.length)
            yield* store.trace(run.id, { at: new Date().toISOString(), step: run.step, handled: { events: consumed } });
          yield* s.record(run, outcome, yield* writeMovedStatus(w, run, moved, graph));
        })
      );
  });

const asideStopped = 'Stopped after two tries. A new comment tries again.';

const answerEndedRuns = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, store } = s;
    const recent = new Date(Date.now() - settledLookbackMs).toISOString();
    const key = (m: Event) => formatEventKey(m.issue, m);
    for (const before of s.runs.filter(r => r.workflow !== s.router && !isRetro(graph, r)))
      yield* withLockedRun(before.id, run =>
        Effect.gen(function* () {
          const w = graph.workflows[run.workflow];
          const n = readIssueNumber(run.subject);
          if (!w || !isRunDone(run)) return;
          if (w.steps.some(s => s.name === run.step) && !w.steps.some(isHumanWaitStep)) return;
          const since = pickNewest(run.eventCursor ?? run.started, recent)!;
          const fresh = (m: Event) => isRemark(m) && m.at >= since;
          if (!run.retried && !s.latest.some(fresh)) return;
          const branch = formatRunBranch(w, run);
          const pulls =
            branch === undefined ? [] : (yield* findSubjects({ branch })).filter(t => t.pull?.branch === branch);
          const places = new Set([n, ...pulls.map(t => t.number)]);
          const woke = s.latest.filter(m => fresh(m) && places.has(m.issue));
          const lines = yield* Stream.runCollect(store.read(run.id));
          const handled = readHandled(lines);
          const open = findOpenBatch(lines);
          const later = woke.filter(m => !open?.events.includes(key(m)) && !handled.has(key(m)));
          const allowed = 2 * (1 + later.length);
          if (open ? open.tries >= allowed : !woke.length) return;
          const answerer = findAnswerer(w, run.step);
          const comments = open
            ? yield* readBatch(s, open.events)
            : (yield* readBatch(s, woke.filter(m => !handled.has(key(m))).map(key))).filter(
                m =>
                  !answerer ||
                  pickOwnerRun(graph, s.all, m, pulls.find(t => t.number === m.issue)?.pull?.branch)?.id === run.id
              );
          const keys = open?.events ?? comments.map(key);
          const at = new Date().toISOString();
          if (!keys.length) return;
          const gone = { events: [...keys], why: 'its comments are gone' };
          if (!comments.length) return yield* store.trace(run.id, { at, step: run.step, handled: gone });
          if (!answerer) {
            const why = w.steps.some(isHumanWaitStep)
              ? `no step of ${w.name} answers comments`
              : `step ${run.step} is no longer in ${w.name}`;
            return yield* writeRefusal(s, run, comments, why, keys);
          }
          const on = comments.findLast(m => m.issue !== n)?.issue;
          const pr =
            findBranchPull(
              pulls.filter(t => t.number === on),
              branch
            ) ?? findBranchPull(pulls, branch);
          if (s.young(n) || (pr && s.young(pr.number))) return s.defer?.(n);
          const admitted = yield* runAsideHooks(w, run, makeRunGraph(graph, run));
          if (admitted.why) return yield* writeRefusal(s, run, comments, admitted.why, keys);
          const tries = (open?.tries ?? 0) + 1;
          const woken = { ...admitted.run, replyTo: s.findReplyThreads(comments) };
          const failed = yield* s.runBatchAside(w, woken, keys, comments, pr).pipe(
            Effect.as(undefined),
            Effect.catch(e =>
              e._tag === 'StoreError'
                ? Effect.fail(e)
                : Effect.gen(function* () {
                    yield* Effect.logError(`aside of ended run ${run.id}`, e);
                    yield* s.traceAsk(
                      run,
                      tries < allowed ? formatFailure(e) : `${formatFailure(e)}\n\n${asideStopped}`
                    );
                    return formatFailure(e);
                  })
            )
          );
          if (failed !== undefined) {
            yield* store.put({ ...admitted.run, retried: true });
            if (tries < allowed) return s.defer?.(n);
            return yield* writeRefusal(s, run, comments, `${failed.split('\n')[0]} ${asideStopped}`);
          }
          yield* store.trace(run.id, { at, step: run.step, handled: { events: [...keys] } });
          const { retried: _retried, ...rest } = admitted.run;
          yield* store.put({ ...rest, eventCursor: pickNewest(run.eventCursor, ...comments.map(m => m.at))! });
          if (later.some(m => !keys.includes(key(m)))) s.defer?.(n);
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
        if (yield* startRun(begun, r => Effect.as(writeReceivedEvents(r, fresh.map(s.unmove), r.started), r)))
          touched.push(begun);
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
    for (const before of s.runs.map(s.current).filter(r => r.status === 'waiting' || r.status === 'done'))
      yield* withLockedRun(before.id, r =>
        Effect.gen(function* () {
          if ((r.status !== 'waiting' && r.status !== 'done') || r.onto || isParked(r) || !newest(r)) return;
          if (r.waiting && 'why' in r.waiting) return;
          const w = graph.workflows[r.workflow];
          const pull = w && findRunPull(w, r, issues)?.pull;
          if (!w?.steps.some(isHumanWaitStep) || !pull || all.some(c => c.parent === r.id && !isRunDone(c))) return;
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

const driveRunningRuns = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, issues, store } = s;
    const live = (yield* store.list({ status: 'running' })).filter(s.mine).filter(r => graph.workflows[r.workflow]);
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

const writeUnsyncedStatus = ({ graph, store, touched, mine }: SyncState, running: Run[]) =>
  Effect.flatMap(store.list(), all =>
    Effect.forEach(
      all.filter(
        r =>
          r.statusUnsynced &&
          mine(r) &&
          graph.workflows[r.workflow] &&
          ![...touched, ...running].some(l => l.id === r.id)
      ),
      before =>
        withLockedRun(before.id, r =>
          r.statusUnsynced ? writeStatus(graph.workflows[r.workflow]!, r, graph) : Effect.void
        )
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
    const { running, driven } = yield* driveRunningRuns(s);
    yield* writeUnsyncedStatus(s, running);
    const pending = (yield* s.store.list()).filter(r => r.pendingChecks && s.mine(r));
    const ended = yield* runEach(s, pending, r => runEndChecks(s.graph, r.id));
    const moved = [...s.touched.filter(r => !driven.some(d => d.id === r.id)), ...driven];
    return [...moved.filter(r => !ended.some(e => e.id === r.id)), ...ended];
  });
