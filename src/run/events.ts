import { Effect, Schema, Stream } from 'effect';
import { type Comment, type Issue, type Event, Move, parseAgentRequest } from '../event.ts';
import type { EventHook } from '../plugin.ts';
import { OptionalText } from '../proposal.ts';
import { type Prices, getListPriceUsd, readPrices, readPricesPath } from '../prices.ts';
import { getSha } from '../hash.ts';
import type { Graph } from '../folder.ts';
import {
  type Workflow,
  formatTemplate,
  isRunDone,
  isQuiet,
  getEventOutcome,
  getAgentRequest,
  pickEventMove,
  isMoveKind,
  mergeOutcomes,
  pickCommandTarget,
} from '../workflow.ts';
import { type IssueWithPull, getEvents } from '../context.ts';
import { Tracker, findBranchPull } from '../tracker.ts';
import { Store } from '../store.ts';
import { makeContinuedMeta } from '../meta.ts';
import { getStepReturns } from '../graph.ts';
import { type Run, type StoreError, type Trace, type TrackerError } from '../types.ts';

export const isInScope = (graph: Graph, issue?: Issue) =>
  graph.milestone === undefined || issue?.milestone === graph.milestone;

export const isBoardGraph = (graph: Graph) => Object.values(graph.workflows).some(w => w.on.issues?.column);

export const formatRunBranch = (
  w: Pick<Workflow, 'branch'> | undefined,
  run: Pick<Run, 'issue' | 'checkout'>,
  issues: Issue[] = []
) =>
  run.checkout?.branch ??
  (w?.branch === undefined
    ? undefined
    : formatTemplate(w.branch, issues.find(t => t.number === run.issue) ?? { number: run.issue }));

export const readEarlierBranch = (w: Workflow, run: Run, named: string) =>
  Effect.gen(function* () {
    const before = (yield* (yield* Store).list({ issue: run.issue }))
      .filter(r => r.workflow === w.name && r.id !== run.id && r.started < run.started && r.checkout?.branch)
      .toSorted((a, b) => a.started.localeCompare(b.started))
      .at(-1);
    const branch = before?.checkout?.branch ?? named;
    const pull = findBranchPull(yield* (yield* Tracker).issues({ branch }), branch);
    return { before, branch, pull };
  });

const readWorkedPull = (graph: Graph, issue: Issue) =>
  Effect.gen(function* () {
    const branch = (yield* (yield* Store).list({ issue: issue.number }))
      .flatMap(r => {
        const branch = formatRunBranch(graph.workflows[r.workflow], r, [issue]);
        return branch === undefined ? [] : [{ started: r.started, branch }];
      })
      .toSorted((a, b) => a.started.localeCompare(b.started))
      .at(-1)?.branch;
    return branch === undefined
      ? undefined
      : findBranchPull(yield* (yield* Tracker).issues({ branch }), branch)?.number;
  });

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
    const typed = (yield* Stream.runCollect((yield* Store).read(run.id))).flatMap(t =>
      'event' in t && t.event.source === 'cli' ? [t.event] : []
    );
    const review = pull !== undefined ? yield* tracker.issue(pull) : undefined;
    return {
      issue: { ...issue, events: [...issue.events, ...typed.filter(m => m.issue !== review?.number)] },
      ...(review && {
        pull: { ...review, events: [...review.events, ...typed.filter(m => m.issue === review.number)] },
      }),
    };
  });

const getEventKey = (m: Event) =>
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

export const writeReceivedEvents = (run: Pick<Run, 'id' | 'step'>, events: readonly Event[], since?: string) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const lines = yield* Stream.runCollect(store.read(run.id));
    const known = new Set(lines.flatMap(t => ('event' in t ? [getEventKey(t.event)] : [])));
    const received = new Map(events.filter(m => m.source !== 'cli').map(m => [getEventKey(m), m]));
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

export const makeCommentEvent = (
  { id, issue, actor, at, source }: Pick<Event, 'id' | 'issue' | 'actor' | 'at' | 'source'>,
  text: string,
  body = text,
  parent?: Comment
): Event => ({
  id,
  issue,
  kind: 'comment',
  actor,
  bot: false,
  trusted: true,
  at,
  ...(source && { source }),
  comment: {
    id: '',
    author: actor,
    body,
    agentRequest: parseAgentRequest(text),
    at,
    ...(parent && { path: parent.path!, line: parent.line, under: parent.under ?? parent.id }),
  },
});

export const readContinuedRun = (run: Run, events: Event[]) =>
  Effect.gen(function* () {
    if (!events.some(event => event.source === 'cli')) return run;
    const lines = yield* Stream.runCollect((yield* Store).read(run.id));
    const accepted = lines
      .flatMap(line =>
        'event' in line &&
        line.meta &&
        line.event.source === 'cli' &&
        events.some(event => event.source === 'cli' && event.id === line.event.id)
          ? [{ meta: line.meta, at: line.event.at }]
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

export const isRouted = (graph: Graph, w: Workflow, m: Event) =>
  !isDeliveredTo(graph, w.name, m) && getAgentRequest(m)?.command === undefined;

export const readHooks = (graph: Graph) =>
  Effect.gen(function* () {
    const tracker = yield* Tracker;
    const { writeField } = tracker;
    return graph.registry.hooks.map(hook => ({
      ...hook,
      context: {
        repo: graph.repo,
        settings: hook.settings,
        tracker: {
          searchIssues: (...args: Parameters<typeof tracker.searchIssues>) =>
            Effect.runPromise(tracker.searchIssues(...args)),
          ...(writeField && {
            writeField: (...args: Parameters<typeof writeField>) => Effect.runPromise(writeField(...args)),
          }),
        },
      },
    }));
  });

export const readHookMoves = (graph: Graph, w: Workflow, run: Run, events: readonly Event[]) =>
  Effect.gen(function* () {
    const hooked = new Map<string, Move>();
    const hookable = events
      .filter(
        m =>
          m.trusted &&
          !m.bot &&
          isMoveKind(m.kind) &&
          getAgentRequest(m)?.command === undefined &&
          isDeliveredTo(graph, w.name, m)
      )
      .toSorted((a, b) => a.at.localeCompare(b.at));
    if (run.waiting?.on === 'limits' || hookable.length === 0) return { hooked };
    const hooks = (yield* readHooks(graph)).filter(hook => hook.event);
    if (hooks.length === 0) return { hooked };
    const store = yield* Store;
    const lines = (yield* Stream.runCollect(store.read(run.id))).flatMap(t => ('hook' in t ? [t.hook] : []));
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
            const result = yield* Effect.tryPromise(async signal =>
              hook.event!(
                {
                  event: m,
                  issue: { number, labels, author },
                  run: { id: run.id, workflow: run.workflow, step: run.step, status: run.status },
                  ...(move && { move }),
                },
                { ...hook.context, signal, priceUsd }
              )
            ).pipe(
              Effect.timeout('30 seconds'),
              Effect.flatMap(
                Schema.decodeUnknownEffect(
                  Schema.UndefinedOr(
                    Schema.Union([
                      Move,
                      Schema.Struct({ move: Move, why: OptionalText, usd: Schema.optionalKey(Schema.Finite) }),
                    ])
                  ),
                  { onExcessProperty: 'error' }
                )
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
        if (line.move && pickEventMove(w, run, m, line.move) === line.move) last = line.move;
      }
      if (last) hooked.set(m.id, last);
    }
    return { hooked };
  });

export const readEventOutcome = (graph: Graph, w: Workflow, run: Run, t: IssueWithPull) =>
  Effect.gen(function* () {
    if (isQuiet(w)) return undefined;
    const router = findRouter(graph)?.name;
    const tells = (yield* Stream.runCollect((yield* Store).read(run.id))).flatMap(t =>
      'event' in t && t.event.source === 'run' ? [t.event] : []
    );
    const runs = yield* Effect.flatMap(Store, s => s.list({ issue: run.issue }));
    const since = run.eventCursor ?? run.started;
    const events = getEvents(t).filter(m => m.at > since);
    const { hooked, held } = yield* readHookMoves(graph, w, run, events);
    const fresh = [...events, ...tells.filter(m => m.at > since)];
    const taken = fresh.flatMap(m => {
      const delivered = { ...m, issue: run.issue };
      const o =
        tells.includes(m) || !isRouted(graph, w, m)
          ? getEventOutcome(
              w,
              run,
              delivered,
              fresh,
              pickCommandTarget(graph, runs, delivered, router, tells.includes(m) ? run : undefined),
              hooked.get(m.id)
            )
          : undefined;
      return o && (o.kind === 'stop' || held === undefined || m.at < held) ? [{ o, at: m.at, event: m }] : [];
    });
    const outcome = mergeOutcomes(taken.map(s => s.o));
    return outcome && { outcome, at: pickNewest(...taken.map(s => s.at))!, events: taken.map(s => s.event) };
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
