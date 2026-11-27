import { Effect, Option, Schema, Stream } from 'effect';
import { formatEventLine } from '../context.ts';
import { Tracker, currentRunLinkRef, findBranchPull } from '../tracker.ts';
import type { Event, Issue, VerbCall } from '../event.ts';
import { PluginMetadata } from '../meta.ts';
import { type Graph, makeRunGraph } from '../folder.ts';
import { Sandbox } from '../sandbox.ts';
import { Store } from '../store.ts';
import { getSha } from '../hash.ts';
import { makeOutcomeLine } from '../trace.ts';
import {
  begin,
  findTrustedLabel,
  makeRunWithFreshRound,
  transition,
  type Workflow,
  isHumanWaitStep,
  isIssueTriggered,
  isQuiet,
  isRunDone,
} from '../workflow.ts';
import {
  getEventOutcome,
  isCommand,
  makeCallEvent,
  makeEventWithCall,
  mergeOutcomes,
  pickVerbTarget,
} from '../verbs.ts';
import { type Services, formatFailure } from './execute.ts';
import {
  formatRunBranch,
  isInScope,
  isBoardGraph,
  isRetro,
  findSettledRuns,
  findRouter,
  pickNewest,
  isDeliveredTo,
  readContinuedRun,
  isRouted,
  readHookMoves,
  writeReceivedEvents,
} from './events.ts';
import { isParked, writeEyes, writeMovedStatus, writeStatus, runEndChecks } from './settle.ts';
import { formatSettled, makeRunId, startRun } from './start.ts';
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
    const tracker = yield* Tracker;
    const parent = yield* tracker.issue(n);
    if (parent.pull) return parent.state === 'merged';
    const run = (yield* (yield* Store).list({ issue: n }))
      .filter(r => r.checkout?.branch)
      .toSorted((a, b) => a.started.localeCompare(b.started))
      .at(-1);
    const branch = formatRunBranch(w, run ?? { issue: n }, [parent]);
    return branch === undefined || (yield* tracker.issues({ branch })).some(p => p.state === 'merged');
  }).pipe(Effect.catch(e => Effect.as(Effect.logWarning(`stack parent #${n}`, e), true)));

export const parseRunMeta = (meta: Run['meta']) =>
  Schema.decodeUnknownEffect(Schema.UndefinedOr(PluginMetadata))(meta).pipe(
    Effect.map(decoded => (decoded ? { meta: decoded } : {})),
    Effect.mapError(() => new TrackerError({ message: 'invalid run metadata' }))
  );

const feedback = (m: Event) =>
  m.trusted &&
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

export const syncIssue = (
  graph: Graph,
  only?: number,
  marked = false,
  debounce = 0,
  meta?: Run['meta'],
  fork?: (id: string, effect: Effect.Effect<Run | undefined, never, Services>) => Effect.Effect<void, never, Services>,
  defer: ((issue: number) => void) | undefined = undefined,
  calls: readonly VerbCall[] = []
): Effect.Effect<Run[], TrackerError | StoreError, Services> =>
  Effect.gen(function* () {
    const supplied = yield* parseRunMeta(meta);
    const store = yield* Store;
    const traceAsk = (r: Run, question: string) =>
      store.trace(r.id, {
        at: new Date().toISOString(),
        step: r.step,
        outcome: { kind: 'ask', question },
        run: { step: r.step, status: r.status, tries: r.tries, rounds: r.rounds },
      });
    const tracker = yield* Tracker;
    const mine = (r: { issue: number }) => only === undefined || r.issue === only;
    const all = yield* store.list();
    const runs = all.filter(mine).filter(r => !isRetro(graph, r) || isParked(r));
    const waiting = runs.filter(r => !isRunDone(r)).map(run => ({ run, at: run.eventCursor ?? run.started }));
    const started = pickNewest(...runs.map(r => r.started));
    const cursor = started === undefined ? '' : [started, ...waiting.map(p => p.at)].sort()[0]!;
    const issues = yield* tracker.issues({ state: 'open' });
    const boards = isBoardGraph(graph);
    const latest = [
      ...(yield* Stream.runCollect(tracker.since(cursor, boards))).map(m => makeEventWithCall(graph, m)),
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
    const onRun = (m: Event): Event => {
      const pulls = m.kind === 'comment' ? issues : [...issues, ...merged];
      const r = all.find(
        r =>
          r.issue !== m.issue &&
          graph.workflows[r.workflow] &&
          !isRetro(graph, r) &&
          findBranchPull(pulls, formatRunBranch(graph.workflows[r.workflow], r, pulls))?.number === m.issue
      );
      if (!r) return m;
      const moved = { ...m, issue: r.issue };
      origin.set(moved, m.issue);
      return moved;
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
    const eyes = (run: Run, m: Event): Effect.Effect<Run, StoreError, Tracker | Store> => {
      const call = calls.find(c => c.id === m.id);
      if (m.source !== undefined)
        return Effect.gen(function* () {
          const trace = yield* Stream.runCollect(store.read(run.id));
          if (call && !trace.some(t => 'call' in t && t.call.id === m.id))
            yield* store.trace(run.id, { at: m.at, step: run.step, call, ...supplied });
          return run;
        });
      return Effect.map(writeEyes(run, origin.get(m) ?? m.issue, m), eyes => (eyes ? { ...run, eyes } : run));
    };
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
    const deliverEventsToWaitingRuns = Effect.gen(function* () {
      waiting.sort((a, b) => b.run.started.localeCompare(a.run.started));
      for (const waitingRun of waiting)
        yield* Effect.gen(function* () {
          if (!(yield* Effect.isSuccess(store.lock(waitingRun.run.id)))) return;
          const run = yield* store.get(waitingRun.run.id);
          if (!run || isRunDone(run)) return;
          const at = run.eventCursor ?? run.started;

          const w = graph.workflows[run.workflow];
          const trace = yield* Stream.runCollect(store.read(run.id));
          const received = trace.flatMap(t => ('call' in t ? [makeCallEvent(t.call)] : []));
          const tells = w ? received.filter(m => m.source === 'run') : [];
          const pending = received
            .filter(m => m.source === 'cli' && !events.some(e => e.source === 'cli' && e.id === m.id))
            .map(m => {
              const moved = { ...m, issue: run.issue };
              origin.set(moved, m.issue);
              return moved;
            });
          yield* writeReceivedEvents(
            run,
            events.filter(m => m.issue === run.issue).map(m => ({ ...m, issue: origin.get(m) ?? m.issue }))
          );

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
          const { hooked, held } = w
            ? yield* readHookMoves(
                graph,
                w,
                run,
                fresh.filter(m => !tells.includes(m))
              )
            : {};
          const taken = (m: Event, lined: Event[] = []) => {
            const o =
              w && (tells.includes(m) || (isParked(run) && isQuiet(w)) || !isRouted(graph, w, m))
                ? getEventOutcome(
                    w,
                    run,
                    m,
                    lined,
                    pickVerbTarget(graph, runs, m, router, tells.includes(m) ? run : undefined),
                    hooked?.get(m.id)
                  )
                : undefined;
            return o && (o.kind === 'stop' || (run.status !== 'running' && (held === undefined || m.at < held)))
              ? o
              : undefined;
          };
          const answers = fresh.filter(m => taken(m));
          const m =
            answers.find(m => m.kind === 'merged') ?? answers.find(a => taken(a)!.kind !== 'answer') ?? answers[0];
          if (!w || !m) return;
          const took = taken(m)!.kind === 'answer' ? answers : [m];
          for (const a of took) used.add(a);
          const lined = events.filter(l => l.issue === run.issue && l.at > at);
          const outcome = mergeOutcomes([m, ...took.filter(a => a !== m)].map(a => taken(a, a === m ? lined : [])!))!;
          yield* Effect.forEach(
            took.filter(a => a !== m),
            a => writeEyes(run, origin.get(a) ?? a.issue, a)
          );
          const woken = makeRunWithFreshRound(w, {
            ...(m.kind === 'comment' && (m.comment?.id || m.source === 'cli') ? yield* eyes(run, m) : run),
            replyTo: findReplyThreads([m, ...took.filter(a => a !== m)]),
          });
          const step = w.steps.find(s => s.name === run.step);
          const pr = findBranchPull(issues, formatRunBranch(w, run, issues));
          const aside: { run: Run; outcome?: Outcome; again?: boolean } | undefined =
            outcome.kind !== 'answer' || !step || !isHumanWaitStep(step)
              ? undefined
              : yield* (
                  pr?.pull && !(tells.includes(m) && step.back)
                    ? runAside(w, woken, makeRunGraph(graph, woken), outcome.text, pr.pull, pr.number)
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
                      yield* traceAsk(run, formatFailure(e));
                      if (!run.retried)
                        return {
                          run: { ...run, ...(woken.eyes && { eyes: woken.eyes }), retried: true as const },
                          again: true,
                        };
                      return {
                        run: yield* writeStatus(
                          w,
                          { ...woken, waiting: { on: 'engine', error: e._tag }, retried: true },
                          graph
                        ),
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
            took.map(event => ({ ...event, issue: origin.get(event) ?? event.issue }))
          );
          yield* record(run, outcome, yield* writeMovedStatus(w, run, moved, graph));
        }).pipe(Effect.scoped);
    });
    yield* deliverEventsToWaitingRuns;
    const wakeParentRuns = Effect.gen(function* () {
      for (const before of runs.filter(r => r.status === 'waiting' && !touched.some(t => t.id === r.id)))
        yield* Effect.gen(function* () {
          if (!(yield* Effect.isSuccess(store.lock(before.id)))) return;
          const parent = yield* store.get(before.id);
          if (!parent || parent.status !== 'waiting') return;
          const w = graph.workflows[parent.workflow];
          const waited = parent.waiting?.on === 'run' && parent.waiting.id;
          const child = all.find(c => c.parent === parent.id && c.id === waited && c.status !== 'running');
          const due = !child && parent.waiting?.on === 'engine' && (yield* isEngineRetryDue(parent.id));
          if (!w || (!child && !due)) return;
          const outcome: Outcome = { kind: 'answer', text: child ? formatSettled(child) : engineRetry };
          const next = transition(w, parent, outcome);
          yield* record(parent, outcome, child ? next : yield* writeMovedStatus(w, parent, next, graph));
        }).pipe(Effect.scoped);
    });
    yield* wakeParentRuns;

    const startTriggeredRuns = Effect.gen(function* () {
      const busy = new Set(
        runs
          .map(current)
          .filter(r => !isRunDone(r) && !isRetro(graph, r))
          .map(r => `${r.workflow}#${r.issue}`)
      );
      const open = new Set(issues.filter(t => isInScope(graph, t)).map(t => t.number));
      const labelled = Object.values(graph.workflows).filter(w => w.on.issues?.label);
      const assigned = (issue: number) =>
        Effect.map(tracker.issue(issue), t => labelled.find(w => findTrustedLabel(t.events, w.on.issues!.label!)));
      const start = (w: Workflow, issue: number, at: string, m?: Event, restart?: string) =>
        Effect.gen(function* () {
          const last = all
            .filter(r => r.issue === issue && r.workflow === w.name)
            .sort((a, b) => a.started.localeCompare(b.started))
            .at(-1);
          const step = w.steps.find(s => s.name === restart);
          const restarts = events.filter(n => {
            const t = n.issue === issue && pickVerbTarget(graph, runs, n, router);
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
            ...supplied,
            ...(restartedAt && restartedAt > at && { eventCursor: restartedAt }),
            ...(m?.kind === 'comment' && { replyTo: findReplyThreads([m]) }),
            ...(restart !== undefined && last?.answers && { answers: last.answers }),
          };
          const run = yield* startRun(begun, run =>
            Effect.andThen(
              writeReceivedEvents(run, m ? [{ ...m, issue: origin.get(m) ?? m.issue }] : [], run.started),
              Effect.flatMap(writeStatus(w, run, graph), r => (m ? eyes(r, m) : Effect.succeed(r)))
            )
          );
          if (!run) return;
          busy.add(`${w.name}#${issue}`);
          const mark = w.on.issues?.label;
          if (mark !== undefined && m && m.kind !== 'label' && isIssueTriggered(w, m))
            yield* tracker.apply(issue, { kind: 'label', add: [mark] }).pipe(
              Effect.flatMap(applied => store.trace(run.id, { at: new Date().toISOString(), step: run.step, applied })),
              Effect.catchTag('TrackerError', e => Effect.logWarning(`label for run ${run.id}`, e))
            );
          touched.push(run);
        });
      const refuseCommand = (m: Event, why: string) =>
        Effect.gen(function* () {
          const issue = origin.get(m) ?? m.issue;
          const key = getSha(JSON.stringify(['refuse', issue, m.comment?.id, m.at, m.comment?.body]));
          if (!(yield* Effect.isSuccess(store.lock(`refuse-${key}`)))) return;
          const reply = { kind: 'comment', body: why } as const;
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
      for (const m of events) {
        const target = pickVerbTarget(graph, runs, m, router);
        if (target && 'why' in target) {
          if (m.trusted) yield* refuseCommand(m, target.why);
          continue;
        }
        if (target && (['stop', 'cancel', 'resume'].includes(target.verb) || (target.verb === 'answer' && target.run)))
          continue;
        const relabelled = events.some(
          n => n.issue === m.issue && n.label === m.label && n.at > m.at && (n.kind === 'label' || n.kind === 'unlabel')
        );
        const sourced = Object.values(graph.workflows).find(w => isIssueTriggered(w, m));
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
                ? (target?.workflow ?? triggered[0])
                : routed
                  ? graph.workflows[router]
                  : undefined));
        if (!w || (used.has(m) && restart === undefined) || !(sourced || m.trusted) || young(m.issue)) continue;
        if (!open.has(m.issue) && (m.kind !== 'comment' || !isInScope(graph, yield* tracker.issue(m.issue)))) continue;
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
        if (!held && !old) yield* start(w, m.issue, m.at, m, restart);
      }
      if (
        only !== undefined &&
        !marked &&
        !runs.some(r => !isRunDone(r) && !isRetro(graph, r)) &&
        !touched.some(r => r.issue === only)
      ) {
        const w = triggered[0] ?? (yield* assigned(only));
        if (
          w &&
          isInScope(
            graph,
            issues.find(t => t.number === only)
          )
        )
          yield* start(w, only, new Date().toISOString());
      }
    });
    yield* startTriggeredRuns;

    const startFeedbackRuns = Effect.gen(function* () {
      const pulls = new Map<number, number | undefined>();
      const workedOn = (m: Event) =>
        Effect.gen(function* () {
          if (all.some(r => r.issue === m.issue && !isRetro(graph, r))) return m.issue;
          if (issues.some(t => t.number === m.issue)) return undefined;
          if (!pulls.has(m.issue)) {
            const branch = Option.getOrUndefined(yield* Effect.option(tracker.issue(m.issue)))?.pull?.branch;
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
        for (const m of latest
          .map(onRun)
          .filter(m => feedback(m) && !('why' in (pickVerbTarget(graph, runs, m, router) ?? {})))) {
          const issue = yield* workedOn(m);
          if (issue !== undefined && mine({ issue }))
            eventsByIssue.set(issue, [...(eventsByIssue.get(issue) ?? []), m]);
        }
        const ends = findSettledRuns(graph, w, all).filter(mine);
        for (const issue of new Set([...eventsByIssue.keys(), ...ends.map(r => r.issue)])) {
          const before = all.filter(r => r.issue === issue && r.workflow === w.name);
          if (young(issue)) continue;
          const first = all
            .filter(r => r.issue === issue && !isRetro(graph, r))
            .map(r => r.started)
            .sort()[0];
          const since = pickNewest(first, ...before.map(r => r.started))!;
          const fresh = (eventsByIssue.get(issue) ?? []).filter(
            m =>
              m.at > since && !touched.some(r => r.issue === issue && r.workflow === w.name && r.eventCursor === m.at)
          );
          const ended = ends.filter(r => r.issue === issue);
          if (fresh.length + ended.length === 0) continue;
          const at = pickNewest(...fresh.map(m => m.at), ...ended.map(r => r.ended))!;
          const begun: Run = {
            ...begin(w, { id: makeRunId(w, issue, at), issue, started: at }),
            feedback: [
              fresh.length > 0 && `## What a person said or pushed\n\n${fresh.map(formatEventLine).join('\n\n')}`,
              ended.length > 0 &&
                `## How the runs ended\n\n${ended.map(r => `${r.id}: ${formatSettled(r)}`).join('\n\n')}`,
            ]
              .filter(Boolean)
              .join('\n\n'),
          };
          const received = fresh.map(m => ({ ...m, issue: origin.get(m) ?? m.issue }));
          if (yield* startRun(begun, r => Effect.as(writeReceivedEvents(r, received, r.started), r)))
            touched.push(begun);
        }
      }
    });
    yield* startFeedbackRuns;

    const followMovedBases = Effect.gen(function* () {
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
    yield* followMovedBases;

    const catchUpWaitingRuns = Effect.gen(function* () {
      const newest = (r: Run) =>
        ![...all, ...touched].some(o => o.issue === r.issue && o.workflow === r.workflow && o.started > r.started);
      for (const before of runs.map(current).filter(r => r.status === 'waiting' || r.status === 'done'))
        yield* Effect.gen(function* () {
          if (!(yield* Effect.isSuccess(store.lock(before.id)))) return;
          const r = yield* store.get(before.id);
          if (!r || (r.status !== 'waiting' && r.status !== 'done') || r.onto || isParked(r) || !newest(r)) return;
          if (r.waiting?.on === 'limits') return;
          const w = graph.workflows[r.workflow];
          const pull = w && findBranchPull(issues, formatRunBranch(w, r, issues))?.pull;
          if (!w?.steps.some(isHumanWaitStep) || !pull || all.some(c => c.parent === r.id && !isRunDone(c))) return;
          const sandbox = yield* Sandbox;
          const base = yield* sandbox.readHead(pull.base);
          if (r.blocked?.base === base && r.blocked.head === pull.head && r.blocked.graph === graph.sha) return;
          const { blocked: _, ...ready } = r;
          if (r.blocked) yield* store.put(ready);
          const caught = yield* runCatchUp(w, r, makeRunGraph(graph, r), pull).pipe(
            Effect.catch(e =>
              e._tag === 'StoreError'
                ? Effect.fail(e)
                : Effect.gen(function* () {
                    const head = yield* sandbox.readHead(pull.branch).pipe(Effect.orElseSucceed(() => pull.head));
                    yield* traceAsk(r, `Catch-up failed: ${formatFailure(e)}`);
                    const moved = (yield* store.get(r.id))?.moved;
                    return {
                      run: { ...ready, ...(moved && { moved }), blocked: { base, head, graph: graph.sha } },
                      outcome: undefined,
                    };
                  })
            )
          );
          const next = caught?.outcome && transition(w, caught.run, caught.outcome);
          if (caught?.outcome && next) yield* record(caught.run, caught.outcome, yield* writeStatus(w, next, graph));
          else if (caught) yield* store.put(caught.run);
        }).pipe(
          Effect.scoped,
          Effect.catch(e =>
            e._tag === 'StoreError' ? Effect.fail(e) : Effect.logError(`catch up run ${before.id}`, e)
          )
        );
    });
    yield* catchUpWaitingRuns;

    const forkAll = (runs: Run[], f: (r: Run) => Effect.Effect<Run | undefined, StoreError, Services>) =>
      Effect.as(
        Effect.forEach(runs, r => fork!(r.id, f(r).pipe(Effect.catch(logged(r))))),
        []
      );
    const driveRunningRuns = Effect.gen(function* () {
      const live = (yield* store.list({ status: 'running' })).filter(mine).filter(r => graph.workflows[r.workflow]);
      const holds = new Map(
        yield* Effect.forEach(live, r => Effect.map(findHold(graph, r, issues), why => [r.id, why] as const))
      );
      const hold = (r: Run) => holds.get(r.id);
      yield* Effect.forEach(
        live.filter(r => r.reason !== hold(r)),
        before =>
          Effect.gen(function* () {
            if (!(yield* Effect.isSuccess(store.lock(before.id)))) return;
            const r = yield* store.get(before.id);
            if (r?.status !== 'running') return;
            const { reason: _, ...rest } = r;
            const why = hold(r);
            const next = { ...rest, ...(why && { reason: why }) };
            yield* store.put(next);
            yield* writeStatus(graph.workflows[r.workflow]!, next, graph);
          }).pipe(Effect.scoped)
      );
      const running = live.filter(r => !hold(r)).toSorted((a, b) => a.started.localeCompare(b.started));
      const drive = (r: Run) => runSteps(graph.workflows[r.workflow]!, r, graph);
      const driven = fork
        ? yield* forkAll(running, drive)
        : yield* Effect.forEach(running, r => drive(r).pipe(Effect.catch(logged(r))), {
            concurrency: graph.limits.parallel,
          });
      return { running, driven };
    });
    const { running, driven } = yield* driveRunningRuns;
    const writeUnsyncedStatus = Effect.gen(function* () {
      const looked = [...touched, ...running];
      yield* Effect.forEach(
        (yield* store.list()).filter(
          r => r.statusUnsynced && mine(r) && graph.workflows[r.workflow] && !looked.some(l => l.id === r.id)
        ),
        before =>
          Effect.gen(function* () {
            if (!(yield* Effect.isSuccess(store.lock(before.id)))) return;
            const r = yield* store.get(before.id);
            if (r?.statusUnsynced) yield* writeStatus(graph.workflows[r.workflow]!, r, graph);
          }).pipe(Effect.scoped)
      );
    });
    yield* writeUnsyncedStatus;
    const runPendingEndChecks = Effect.gen(function* () {
      const owing = (yield* store.list()).filter(r => r.pendingChecks && mine(r));
      return fork
        ? yield* forkAll(owing, r => runEndChecks(graph, r.id))
        : (yield* Effect.forEach(owing, r => runEndChecks(graph, r.id), { concurrency: graph.limits.parallel })).filter(
            r => r !== undefined
          );
    });
    const ended = yield* runPendingEndChecks;
    const moved = [...touched.filter(r => !driven.some(d => d.id === r.id)), ...driven];
    return [...moved.filter(r => !ended.some(e => e.id === r.id)), ...ended];
  });
