import { Effect, Option, Schema, Stream } from 'effect';
import { formatEventLine, formatParagraphs } from '../context.ts';
import { Tracker, currentRunLinkRef, findBranchPull } from '../tracker.ts';
import type { Event, Issue, VerbCall } from '../event.ts';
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
} from '../verbs.ts';
import { type Services, formatFailure } from './execute.ts';
import {
  formatRunBranch,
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
  readNewestBranch,
  writeReceivedEvents,
  runHooks,
} from './events.ts';
import { writeMovedStatus, writeStatus, runEndChecks } from './settle.ts';
import { formatSettled, makeRunId, queueVerbCall, startRun } from './start.ts';
import { runAside, runFollow, runCatchUp } from './follow.ts';
import { runSteps } from './steps.ts';
import { type Outcome, type Run, SessionStop, type StoreError, type Trace, TrackerError } from '../types.ts';

const findHold = (graph: Graph, r: Run, open: Issue[]) =>
  Effect.gen(function* () {
    const w = graph.workflows[r.workflow]!;
    const t = open.find(t => t.number === r.issue);
    if (w.branch === undefined || !t) return undefined;
    const closes = (t.dependsOn ?? []).filter(n => open.some(o => o.number === n)).map(n => `#${n}`);
    const on = graph.stacks && !r.checkout ? t.stacksOn : undefined;
    const parent = open.find(o => o.number === on);
    const waits = parent && !parent.pull && !findBranchPull(open, formatRunBranch(w, { issue: on! }, open));
    const dropped = on !== undefined && !parent && !(yield* isWorkLanded(w, on));
    const until = [
      closes.length && `${closes.join(', ')} ${closes.length > 1 ? 'close' : 'closes'}`,
      waits && `#${on} has a pull request`,
    ].filter(Boolean);
    const why = [
      until.length && `until ${until.join(' and ')}`,
      dropped && `#${on}, which it stacks on, closed without a merged pull request`,
    ].filter(Boolean);
    return why.length ? why.join('; ') : undefined;
  });

const isWorkLanded = (w: Workflow, n: number) =>
  Effect.gen(function* () {
    const parent = yield* (yield* Tracker).issue(n);
    if (parent.pull) return parent.state === 'merged';
    const { branch, pulls } = yield* readNewestBranch(
      n,
      r => !!r.checkout?.branch,
      r => formatRunBranch(w, r ?? { issue: n }, [parent])
    );
    return branch === undefined || pulls.some(p => p.state === 'merged');
  }).pipe(Effect.catch(e => Effect.as(Effect.logWarning(`stack parent #${n}`, e), true)));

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
  trace.findLast(t => ('call' in t ? t.call.source.origin === 'run' : !('event' in t) && !('inputs' in t)))?.at;

const engineRetry = 'Tried again after an engine error. Go on from where the run was.';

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
  {
    issue: only,
    marked = false,
    debounce = 0,
    meta,
    fork,
    defer,
    calls = [],
  }: {
    issue?: number;
    marked?: boolean | undefined;
    debounce?: number;
    meta?: Run['meta'];
    fork?: DriveFork | undefined;
    defer?: (issue: number) => void;
    calls?: readonly VerbCall[];
  } = {}
) =>
  Effect.gen(function* () {
    const supplied = yield* parseRunMeta(meta);
    const store = yield* Store;
    const traceAsk = (r: Run, question: string) =>
      store.trace(r.id, makeOutcomeLine(r.step, { kind: 'ask', question }, r));
    const tracker = yield* Tracker;
    const mine = (r: { issue: number }) => only === undefined || r.issue === only;
    const all = yield* store.list();
    const runs = all.filter(mine).filter(r => !isRetro(graph, r) || isParked(r));
    const waiting = runs.filter(r => !isRunDone(r)).map(run => ({ run, at: run.eventCursor ?? run.started }));
    const started = pickNewest(...runs.map(r => r.started));
    const cursor = started === undefined ? '' : [started, ...waiting.map(p => p.at)].sort()[0]!;
    const issues = yield* tracker.issues({ state: 'open' });
    const latest = [
      ...(yield* Stream.runCollect(tracker.readEvents(cursor, findTriggerColumns(graph))))
        .map(makeColumnTrust(graph))
        .map(m => makeEventWithCall(graph, m)),
      ...calls.map(c => makeCallEvent(c)),
    ];
    const merged = (yield* Effect.forEach(
      latest.filter(m => m.kind === 'merged' && !issues.some(t => t.number === m.issue)),
      m =>
        tracker
          .issue(m.issue)
          .pipe(Effect.catchTag('TrackerError', e => Effect.as(Effect.logWarning(`#${m.issue}`, e), [])))
    )).flat();
    const origin = new Map<Event, number>();
    const moveTo = (m: Event, issue: number) => {
      const moved = { ...m, issue };
      origin.set(moved, m.issue);
      return moved;
    };
    const unmove = (m: Event) => ({ ...m, issue: origin.get(m) ?? m.issue });
    const onRun = (m: Event): Event => {
      const pulls = m.kind === 'comment' ? issues : [...issues, ...merged];
      const r = all.find(
        r =>
          r.issue !== m.issue &&
          graph.workflows[r.workflow] &&
          !isRetro(graph, r) &&
          findBranchPull(pulls, formatRunBranch(graph.workflows[r.workflow], r, pulls))?.number === m.issue
      );
      return r ? moveTo(m, r.issue) : m;
    };
    const findReplyThreads = (ms: Event[]): NonNullable<Run['replyTo']> => {
      const places = ms.map(m => {
        const c = m.kind === 'comment' ? m.comment : undefined;
        return {
          issue: origin.get(m) ?? m.issue,
          ...((c?.path ?? c?.under) !== undefined && { under: c!.under ?? c!.id }),
        };
      });
      return places.filter((s, i) => places.findIndex(t => t.issue === s.issue && t.under === s.under) === i);
    };
    const writeCallLine = (run: Run, m: Event) => {
      const call = calls.find(c => c.id === m.id);
      return call ? queueVerbCall(run, call, supplied.meta) : Effect.void;
    };
    const deliver = (run: Run, ms: Event[]) =>
      runHooks(graph, run, 'delivery', { issue: run.issue, events: ms.map(unmove) });
    const triggered = Object.values(graph.workflows).filter(w => w.on.issue_comment);
    const router = findRouter(graph)?.name;
    const young = (issue: number) =>
      debounce > 0 &&
      latest.some(
        m => (m.issue === issue || onRun(m).issue === issue) && m.trusted && Date.now() - Date.parse(m.at) < debounce
      );
    if (only !== undefined && young(only)) defer?.(only);
    const events = latest.map(onRun).filter(mine);
    const used = new Set<Event>();
    const touched: Run[] = [];
    const current = (r: Run) => touched.find(t => t.id === r.id) ?? r;
    const record = (run: Run, outcome: Outcome, next: Run) =>
      Effect.gen(function* () {
        yield* store.trace(run.id, makeOutcomeLine(run.step, outcome, next));
        yield* store.put(next);
        touched.push(next);
      });
    return {
      graph,
      only,
      marked,
      fork,
      supplied,
      store,
      tracker,
      traceAsk,
      mine,
      all,
      runs,
      waiting,
      issues,
      latest,
      origin,
      moveTo,
      unmove,
      onRun,
      findReplyThreads,
      writeCallLine,
      deliver,
      triggered,
      router,
      young,
      events,
      used,
      touched,
      current,
      record,
    };
  });

type SyncState = Effect.Success<ReturnType<typeof readSync>>;

const deliverEventsToWaitingRuns = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, store, events, unmove, young, used, issues } = s;
    s.waiting.sort((a, b) => b.run.started.localeCompare(a.run.started));
    for (const waitingRun of s.waiting)
      yield* withLockedRun(waitingRun.run.id, run =>
        Effect.gen(function* () {
          if (isRunDone(run)) return;
          const at = run.eventCursor ?? run.started;

          const w = graph.workflows[run.workflow];
          const trace = yield* Stream.runCollect(store.read(run.id));
          const received = findCallEvents(trace);
          const tells = w ? received.filter(m => m.source === 'run') : [];
          const pending = received
            .filter(m => m.source === 'cli' && !events.some(e => e.source === 'cli' && e.id === m.id))
            .map(m => s.moveTo(m, run.issue));
          yield* writeReceivedEvents(run, events.filter(m => m.issue === run.issue).map(unmove), undefined, trace);

          const fresh =
            w && !young(run.issue)
              ? [...events, ...pending, ...tells].filter(
                  m =>
                    m.issue === run.issue &&
                    m.at > at &&
                    (!isParked(run) || m.at > (findLastMove(trace) ?? at)) &&
                    !used.has(m)
                )
              : [];
          const moves = w
            ? yield* readHookMoves(
                graph,
                w,
                run,
                fresh.filter(m => !tells.includes(m)),
                trace
              )
            : {};
          const taken = (m: Event, lined: Event[] = []) => {
            const o = w && pickEventOutcome(graph, w, run, { runs: s.runs, tells, ...moves }, m, lined);
            return o && (o.kind === 'stop' || run.status !== 'running') ? o : undefined;
          };
          const answers = fresh.filter(m => taken(m));
          const m =
            answers.find(m => m.kind === 'merged') ?? answers.find(a => taken(a)!.kind !== 'answer') ?? answers[0];
          if (!w || !m) return;
          const took = taken(m)!.kind === 'answer' ? answers : [m];
          for (const a of took) used.add(a);
          const lined = events.filter(l => l.issue === run.issue && l.at > at);
          const outcome = mergeOutcomes([m, ...took.filter(a => a !== m)].map(a => taken(a, a === m ? lined : [])!))!;
          const delivered = yield* s.deliver(run, took);
          yield* s.writeCallLine(run, m);
          const woken = makeRunWithFreshRound(w, {
            ...delivered,
            replyTo: s.findReplyThreads([m, ...took.filter(a => a !== m)]),
          });
          const step = w.steps.find(s => s.name === run.step);
          const pr = findBranchPull(issues, formatRunBranch(w, run, issues));
          const aside: { run: Run; outcome?: Outcome; again?: boolean } | undefined =
            outcome.kind !== 'answer' || !step || !isHumanWaitStep(step)
              ? undefined
              : yield* (
                  pr?.pull && !(tells.includes(m) && step.back)
                    ? runAside(w, woken, makeRunGraph(graph, woken), outcome.text, pr.pull, pr.number, unmove(m))
                    : step.back
                      ? Effect.succeed({ run: woken, outcome: { kind: 'back', why: outcome.text } as const })
                      : Effect.fail(
                          new SessionStop({
                            reason: 'provider',
                            detail: 'this wait step has no pull request or way back',
                          })
                        )
                ).pipe(
                  Effect.catch(e =>
                    Effect.gen(function* () {
                      yield* Effect.logError(`aside of run ${run.id}`, e);
                      if (e._tag === 'StoreError') return yield* e;
                      yield* s.traceAsk(run, formatFailure(e));
                      const retried = { ...woken, waiting: { on: 'engine', error: e._tag }, retried: true } as const;
                      return {
                        run: run.retried
                          ? yield* writeStatus(w, retried, graph)
                          : { ...delivered, retried: true as const },
                        again: true,
                      };
                    })
                  )
                );
          if (aside?.again) {
            yield* store.put(aside.run);
            return;
          }
          const moved = yield* readContinuedRun(
            {
              ...transition(w, aside?.run ?? woken, aside?.outcome ?? outcome),
              eventCursor: pickNewest(...took.map(a => a.at))!,
            },
            took.map(unmove)
          );
          yield* s.record(run, outcome, yield* writeMovedStatus(w, run, moved, graph));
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

const isStartedBy = (graph: Graph, w: Workflow, m: Event) =>
  findTriggerCalls(graph, w, m).some(c => c.verb === 'start' && c.source.trusted);

const startWorkflowRun = (s: SyncState, w: Workflow, issue: number, at: string, m?: Event, restart?: string) =>
  Effect.gen(function* () {
    const { graph, store, tracker } = s;
    const last = s.all
      .filter(r => r.issue === issue && r.workflow === w.name)
      .sort((a, b) => a.started.localeCompare(b.started))
      .at(-1);
    const step = w.steps.find(s => s.name === restart);
    const restarts = s.events.filter(n => {
      const t = n.issue === issue && pickVerbTarget(graph, s.runs, n, s.router);
      return restart !== undefined && !!t && !('why' in t) && t.verb === 'restart';
    });
    const restartedAt = pickNewest(...restarts.map(n => n.at));
    const begun = {
      ...begin(
        w,
        {
          id: makeRunId(w, issue, at),
          issue,
          started: at,
          ...(restart !== undefined && last?.reported && { reported: last.reported }),
        },
        step
      ),
      ...s.supplied,
      ...(restartedAt && restartedAt > at && { eventCursor: restartedAt }),
      ...(m?.kind === 'comment' && { replyTo: s.findReplyThreads([m]) }),
      ...(restart !== undefined && last?.answers && { answers: last.answers }),
    };
    const run = yield* startRun(begun, run =>
      Effect.andThen(
        writeReceivedEvents(run, m ? [s.unmove(m)] : [], run.started),
        Effect.flatMap(writeStatus(w, run, graph), r =>
          m ? Effect.tap(s.deliver(r, [m]), () => s.writeCallLine(r, m)) : Effect.succeed(r)
        )
      )
    );
    if (!run) return;
    const mark = w.on.issues?.label;
    if (mark !== undefined && m && m.kind !== 'label' && isStartedBy(graph, w, m))
      yield* tracker.apply(issue, { kind: 'label', add: [mark] }).pipe(
        Effect.flatMap(applied => store.trace(run.id, { at: new Date().toISOString(), step: run.step, applied })),
        Effect.catchTag('TrackerError', e => Effect.logWarning(`label for run ${run.id}`, e))
      );
    s.touched.push(run);
    return run;
  });

const refuseCommand = ({ graph, store, tracker, origin }: SyncState, m: Event, why: string) =>
  Effect.gen(function* () {
    const body = formatRefusal(graph, m, why);
    if (body === undefined) return;
    const issue = origin.get(m) ?? m.issue;
    const key = getSha(JSON.stringify(['refuse', issue, m.comment?.id, m.at, m.comment?.body]));
    if (!(yield* Effect.isSuccess(store.lock(`refuse-${key}`)))) return;
    const reply = { kind: 'comment', body } as const;
    if (yield* tracker.findPost(issue, reply, key)) return;
    yield* Effect.updateService(tracker.apply(issue, reply), currentRunLinkRef, () => ({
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
    const busy = new Set(
      runs
        .map(s.current)
        .filter(r => !isRunDone(r) && !isRetro(graph, r))
        .map(r => `${r.workflow}#${r.issue}`)
    );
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
        n => n.issue === m.issue && n.label === m.label && n.at > m.at && (n.kind === 'label' || n.kind === 'unlabel')
      );
      const sourced = Object.values(graph.workflows).find(w => isStartedBy(graph, w, m));
      const restart = target?.verb === 'restart' ? (target.input.step ?? '') : undefined;
      const routed =
        router !== undefined &&
        m.kind === 'comment' &&
        m.trusted &&
        !m.bot &&
        !m.call &&
        runs.some(
          r =>
            r.issue === m.issue &&
            r.workflow !== router &&
            !isRunDone(r) &&
            graph.workflows[r.workflow]?.on.comment === 'answer'
        );
      const w =
        m.kind === 'label' && relabelled
          ? undefined
          : (sourced ??
            (m.call !== undefined
              ? (target?.workflow ?? s.triggered[0])
              : routed
                ? graph.workflows[router]
                : undefined));
      if (!w || m.comment?.edited || (s.used.has(m) && restart === undefined) || !(sourced || m.trusted)) continue;
      if (s.young(m.issue)) continue;
      if (!open.has(m.issue) && (m.kind !== 'comment' || !isInScope(graph, yield* s.tracker.issue(m.issue)))) continue;
      const old =
        restart === undefined &&
        runs.some(
          r =>
            r.issue === m.issue &&
            isDeliveredTo(graph, r.workflow, m) &&
            (m.at <= (r.eventCursor ?? r.started) || (sourced && r.workflow === w.name && r.status === 'done'))
        );
      const held =
        restart === undefined
          ? [...busy].some(k => k.endsWith(`#${m.issue}`) && isDeliveredTo(graph, k.slice(0, k.lastIndexOf('#')), m))
          : busy.has(`${w.name}#${m.issue}`);
      if (!held && !old && (yield* startWorkflowRun(s, w, m.issue, m.at, m, restart))) busy.add(`${w.name}#${m.issue}`);
    }
  });

const startUnmarkedRun = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, only } = s;
    if (only === undefined || s.marked || s.runs.some(r => !isRunDone(r) && !isRetro(graph, r))) return;
    if (s.touched.some(r => r.issue === only)) return;
    const w =
      s.triggered[0] ??
      (yield* Effect.map(s.tracker.issue(only), t =>
        Object.values(graph.workflows).find(w => w.on.issues?.label && findTrustedLabel(t.events, w.on.issues.label))
      ));
    if (
      w &&
      isInScope(
        graph,
        s.issues.find(t => t.number === only)
      )
    )
      yield* startWorkflowRun(s, w, only, new Date().toISOString());
  });

const startFeedbackRuns = (s: SyncState) =>
  Effect.gen(function* () {
    const { graph, all, runs, touched, mine } = s;
    const pulls = new Map<number, number | undefined>();
    const workedOn = (m: Event) =>
      Effect.gen(function* () {
        if (all.some(r => r.issue === m.issue && !isRetro(graph, r))) return m.issue;
        if (s.issues.some(t => t.number === m.issue)) return undefined;
        if (!pulls.has(m.issue)) {
          const branch = Option.getOrUndefined(yield* Effect.option(s.tracker.issue(m.issue)))?.pull?.branch;
          const by = all.find(r => {
            const w = graph.workflows[r.workflow];
            return !isRetro(graph, r) && w?.branch !== undefined && branch === formatRunBranch(w, r);
          });
          pulls.set(m.issue, by?.issue);
        }
        return pulls.get(m.issue);
      });
    for (const w of Object.values(graph.workflows).filter(w => w.on.feedback)) {
      const eventsByIssue = new Map<number, Event[]>();
      for (const m of s.latest
        .map(s.onRun)
        .filter(m => feedback(m) && !('why' in (pickVerbTarget(graph, runs, m, s.router) ?? {})))) {
        const issue = yield* workedOn(m);
        if (issue !== undefined && mine({ issue })) eventsByIssue.set(issue, [...(eventsByIssue.get(issue) ?? []), m]);
      }
      const ends = findSettledRuns(graph, w, all).filter(mine);
      for (const issue of new Set([...eventsByIssue.keys(), ...ends.map(r => r.issue)])) {
        const before = all.filter(r => r.issue === issue && r.workflow === w.name);
        if (s.young(issue)) continue;
        const first = all
          .filter(r => r.issue === issue && !isRetro(graph, r))
          .map(r => r.started)
          .sort()[0];
        const since = pickNewest(first, ...before.map(r => r.started))!;
        const fresh = (eventsByIssue.get(issue) ?? []).filter(
          m => m.at > since && !touched.some(r => r.issue === issue && r.workflow === w.name && r.eventCursor === m.at)
        );
        const ended = ends.filter(r => r.issue === issue);
        if (fresh.length + ended.length === 0) continue;
        const at = pickNewest(...fresh.map(m => m.at), ...ended.map(r => r.ended))!;
        const begun: Run = {
          ...begin(w, { id: makeRunId(w, issue, at), issue, started: at }),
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

const followMovedBases = ({ graph, runs, current, issues, tracker, traceAsk }: SyncState) =>
  Effect.gen(function* () {
    for (const r of runs.map(current).filter(r => !isRunDone(r))) {
      const w = graph.workflows[r.workflow];
      const base = r.stackBase;
      if (!base || !w) continue;
      yield* Effect.gen(function* () {
        const on = issues.find(t => t.number === base.pull) ?? (yield* tracker.issue(base.pull));
        const merged = on.state === 'merged';
        if (!on.pull || (on.state !== 'open' && !merged)) return;
        const sandbox = yield* Sandbox;
        const to = merged
          ? {
              branch: on.pull.base,
              sha: yield* sandbox.readHead(on.pull.base),
              pull: findBranchPull(issues, on.pull.base)?.number,
            }
          : { branch: base.branch, sha: on.pull.head, pull: base.pull };
        const branch = formatRunBranch(w, r, issues);
        const tip =
          findBranchPull(issues, branch)?.pull.head ??
          (branch && (yield* sandbox.readHead(branch).pipe(Effect.orElseSucceed(() => undefined))));
        yield* runFollow(w, r, to, tip, makeRunGraph(graph, r));
      }).pipe(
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
      ![...all, ...touched].some(o => o.issue === r.issue && o.workflow === r.workflow && o.started > r.started);
    for (const before of s.runs.map(s.current).filter(r => r.status === 'waiting' || r.status === 'done'))
      yield* withLockedRun(before.id, r =>
        Effect.gen(function* () {
          if ((r.status !== 'waiting' && r.status !== 'done') || r.onto || isParked(r) || !newest(r)) return;
          if (r.waiting && 'why' in r.waiting) return;
          const w = graph.workflows[r.workflow];
          const pull = w && findBranchPull(issues, formatRunBranch(w, r, issues))?.pull;
          if (!w?.steps.some(isHumanWaitStep) || !pull || all.some(c => c.parent === r.id && !isRunDone(c))) return;
          const sandbox = yield* Sandbox;
          const base = yield* sandbox.readHead(pull.base);
          const readBranch = sandbox.readHead(pull.branch).pipe(Effect.orElseSucceed(() => pull.head));
          const head = yield* readBranch;
          if (r.blocked?.base === base && r.blocked.head === head && r.blocked.graph === graph.sha) return;
          const { blocked: _, ...ready } = r;
          if (r.blocked) yield* store.put(ready);
          const caught = yield* runCatchUp(w, r, makeRunGraph(graph, r), pull).pipe(
            Effect.catch(e =>
              e._tag === 'StoreError'
                ? Effect.fail(e)
                : Effect.gen(function* () {
                    const head = yield* readBranch;
                    yield* s.traceAsk(r, `Catch-up failed: ${formatFailure(e)}`);
                    const moved = (yield* store.get(r.id))?.moved;
                    return {
                      run: { ...ready, ...(moved && { moved }), blocked: { base, head, graph: graph.sha } },
                      outcome: undefined,
                    };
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
  Effect.gen(function* () {
    const looked = [...touched, ...running];
    yield* Effect.forEach(
      (yield* store.list()).filter(
        r => r.statusUnsynced && mine(r) && graph.workflows[r.workflow] && !looked.some(l => l.id === r.id)
      ),
      before =>
        withLockedRun(before.id, r =>
          r.statusUnsynced ? writeStatus(graph.workflows[r.workflow]!, r, graph) : Effect.void
        )
    );
  });

const runPendingEndChecks = (s: SyncState) =>
  Effect.gen(function* () {
    const owing = (yield* s.store.list()).filter(r => r.pendingChecks && s.mine(r));
    return yield* runEach(s, owing, r => runEndChecks(s.graph, r.id));
  });

export const syncIssue = (
  graph: Graph,
  options?: Parameters<typeof readSync>[1]
): Effect.Effect<Run[], TrackerError | StoreError, Services> =>
  Effect.gen(function* () {
    const s = yield* readSync(graph, options);
    yield* deliverEventsToWaitingRuns(s);
    yield* wakeParentRuns(s);
    yield* startTriggeredRuns(s);
    yield* startUnmarkedRun(s);
    yield* startFeedbackRuns(s);
    yield* followMovedBases(s);
    yield* catchUpWaitingRuns(s);
    const { running, driven } = yield* driveRunningRuns(s);
    yield* writeUnsyncedStatus(s, running);
    const ended = yield* runPendingEndChecks(s);
    const moved = [...s.touched.filter(r => !driven.some(d => d.id === r.id)), ...driven];
    return [...moved.filter(r => !ended.some(e => e.id === r.id)), ...ended];
  });
