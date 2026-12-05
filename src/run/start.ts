import { Effect, Option, Schedule, Stream } from 'effect';
import type { AgentProposal, Proposal } from '../proposal.ts';
import { findSubjects, readSubject, RestoreRuns, Subjects, writeSubject } from '../subjects.ts';
import { type Workflow, begin, isRunDone, formatParagraphs } from '../workflow.ts';
import {
  type Applied,
  type Issue,
  type VerbCall,
  isRunOn,
  makeSubject,
  readIssueNumber,
  type Subject,
} from '../event.ts';
import { Store } from '../store.ts';
import { LockHeldError } from '../owner.ts';
import type { Graph } from '../folder.ts';
import { getSha } from '../hash.ts';
import { findAnsweredKey, findAppliedBefore, getOperationKey, writeOnce, useRunLink } from './settle.ts';
import { findRouter, isDeliveredTo } from './events.ts';
import { callStatusHooks } from './live.ts';
import { isCommand, isParked, makeCallEvent, pickVerbTarget } from '../verbs.ts';
import { type Run, type RunRecord, type TrackerError } from '../types.ts';

export const makeRunStart = (w: Pick<Workflow, 'name'>, subject: Subject, at: string) => ({
  id: `${w.name}-${subject.id}-${at.replace(/\D/g, '')}`,
  subject,
  started: at,
});

export type IssueProposal = Extract<AgentProposal, { kind: 'issue' }>;

export const startRun = <A extends RunRecord, E = never, R = never>(
  run: A,
  ready: (run: A) => Effect.Effect<A, E, R> = Effect.succeed
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const locked = yield* store.lock(run.id).pipe(
      Effect.as(true),
      Effect.catchIf(
        e => e.cause instanceof LockHeldError,
        () => Effect.succeed(false)
      )
    );
    if (!locked) return;
    if (yield* store.getRecord(run.id)) return;
    yield* store.put(run);
    const first = yield* ready(run);
    if (first !== run) yield* store.put(first);
    return first;
  }).pipe(Effect.scoped);

export const restoreRuns = Effect.gen(function* () {
  const subjects = yield* Subjects;
  if (!subjects.handles(RestoreRuns) || (yield* Effect.flatMap(Store, s => s.listRecords())).length) return [];
  const given = yield* subjects
    .send(RestoreRuns, undefined)
    .pipe(Effect.catchTag('TrackerError', e => Effect.as(Effect.logWarning('restore runs', e), undefined)));
  for (const run of given ?? []) yield* startRun({ ...run, sessions: {} });
  return given;
});

export const isPart = (p: IssueProposal): p is Extract<IssueProposal, { relation: 'part' }> => p.relation === 'part';

const deepest = 3;

const findIssueDepth = (n: number, above = 0): Effect.Effect<number, TrackerError, Subjects> =>
  readSubject(n).pipe(
    Effect.flatMap(t =>
      t.parent === undefined || above >= deepest ? Effect.succeed(above) : findIssueDepth(t.parent, above + 1)
    )
  );

export const createIssues = (graph: Graph, w: Workflow, run: Run, children: IssueProposal[], aside?: boolean) =>
  Effect.gen(function* () {
    if (children.length === 0) return [];
    const { tracker } = yield* Subjects;
    const n = readIssueNumber(run.subject);
    const issue = yield* readSubject(n);
    const depth = yield* findIssueDepth(n);
    const listed = yield* findSubjects({ state: 'open' });
    const open = new Set(listed.map(t => t.title.trim().toLowerCase()));
    const answers = (p: IssueProposal) => findAnsweredKey(run, 'under' in p ? p.under : undefined);
    const ahead = (p: IssueProposal, i: number) => children.slice(0, i).filter(o => answers(o) === answers(p)).length;
    const keys = children.map((p, i) =>
      aside
        ? getSha(JSON.stringify([run.id, answers(p), 'issue', ahead(p, i)]))
        : getOperationKey(run, n, p, `file:${i}`)
    );
    const cached = yield* Effect.forEach(children, (p, i) =>
      findAppliedBefore(run, n, keys[i]!, isPart(p) ? { kind: 'issue', title: p.title, body: p.body } : undefined)
    );
    const refusal = (p: IssueProposal, i: number) => {
      if (issue.withheld) return `#${n} is withheld text from an outsider`;
      if (isPart(p) && open.has(p.title.trim().toLowerCase()) && !cached[i])
        return `${p.title}: an open issue has this title`;
      if (!/^## Done when[ \t]*\r?$/im.test(p.body))
        return `${p.title}: say when it is done under a "## Done when" heading`;
      if (!isPart(p)) return;
      if (depth >= deepest) return `#${n} sits ${depth} issues deep; split it by hand`;
      const named = [...(p.stacks_on === undefined ? [] : [p.stacks_on]), ...(p.depends_on ?? [])];
      if (named.some(k => k < 1 || k > i))
        return `${p.title}: stacks_on and depends_on name an earlier issue here by position`;
      return undefined;
    };
    const refused = children.flatMap((p, i): Applied[] => {
      const reason = refusal(p, i);
      return reason === undefined ? [] : [{ proposal: p, ok: false, reason }];
    });
    if (refused.length > 0) return refused;

    const applied: Applied[] = [];
    const numbers: number[] = [];
    for (const [i, p] of children.entries()) {
      const key = keys[i]!;
      if (cached[i]) {
        const a = cached[i]!;
        applied.push(a);
        numbers.push(a.proposal.kind === 'issue' ? Number(a.id) : a.issue!);
        continue;
      }
      const links = isPart(p)
        ? [
            ...(p.stacks_on === undefined ? [] : [`Stacks on #${numbers[p.stacks_on - 1]}`]),
            ...(p.depends_on ?? []).map(k => `Depends on #${numbers[k - 1]}`),
          ].join('\n')
        : `Found while working on #${n}`;
      const same = isPart(p)
        ? undefined
        : listed.find(t => t.title.trim().toLowerCase() === p.title.trim().toLowerCase() && isAddable(t, p.relation, n))
            ?.number;
      if (same !== undefined) {
        const comment: Proposal = { kind: 'comment', body: [p.body, links].join('\n\n') };
        applied.push(yield* writeOnce(run, same, key, writeSubject(same, comment), comment));
        numbers.push(same);
        continue;
      }
      const filed: Proposal = {
        kind: 'issue',
        title: p.title,
        body: formatParagraphs([p.body, links]),
        ...(isPart(p) ? { parent: n, labels: [`size/${p.size}`] } : { labels: [p.relation] }),
      };
      const a = yield* writeOnce(run, n, key, writeSubject(n, filed), filed);
      applied.push(a);
      if (!a.ok) break;
      numbers.push(Number(a.id));
    }
    const parts = numbers.filter((_, i) => isPart(children[i]!));
    if (parts.length === 0) return applied;
    const summary: Proposal = { kind: 'comment', body: `Split into:\n\n${parts.map(n => `- [ ] #${n}`).join('\n')}` };
    applied.push(
      yield* writeOnce(run, n, getOperationKey(run, n, summary, 'file-summary'), writeSubject(n, summary), summary)
    );
    for (const [i, k] of numbers.entries()) {
      const p = children[i]!;
      if (!isPart(p) || p.size !== 'XL' || depth + 1 >= deepest) continue;
      const child = yield* startRun(begin(w, makeRunStart(w, makeSubject(tracker, k), new Date().toISOString())));
      if (child) yield* callStatusHooks(graph, child);
    }
    return applied;
  }).pipe(useRunLink(run));

const isAddable = (t: Issue, relation: string, source: number) =>
  !t.pull &&
  t.labels.includes(relation) &&
  (relation === 'graph' || t.body.trimEnd().endsWith(`Found while working on #${source}`));

export const readFiledIssues = (source: number) =>
  Effect.map(findSubjects({ state: 'open' }), open => {
    const listed = open.filter(t => isAddable(t, 'follow-up', source) || isAddable(t, 'graph', source));
    return (
      listed.length > 0 &&
      `Open follow-up and graph issues. To add to one, propose an issue with its exact title:\n${listed.map(t => `- #${t.number} ${t.title}`).join('\n')}`
    );
  });

export const formatSettled = (run: Run) =>
  `${run.workflow} on #${run.subject.id} ${
    run.status === 'done'
      ? 'is done'
      : run.status === 'stopped'
        ? `stopped: ${run.reason}`
        : run.reason
          ? `asks: ${run.reason}`
          : 'waits for review'
  }`;

export const findUndispatchable = (
  graph: Graph,
  run: Pick<Run, 'id'>,
  proposed: Extract<Proposal, { kind: 'run' }>[],
  isHuman = false
) =>
  Effect.gen(function* () {
    const [p] = proposed;
    if (!p) return [];
    const w = graph.workflows[p.workflow];
    const issue = Option.getOrUndefined(yield* Effect.option(readSubject(p.issue)));
    const held = (yield* Effect.flatMap(Store, s => s.list())).some(
      r => isRunOn(r, p.issue) && r.workflow === p.workflow && !isRunDone(r) && r.id !== run.id
    );
    const reason =
      proposed.length > 1
        ? 'propose one run at a time'
        : !w
          ? `the graph has no workflow ${p.workflow}`
          : p.step !== undefined && !w.steps.some(s => s.name === p.step)
            ? `${p.workflow} has no step ${p.step}`
            : !isHuman && !w.on.dispatch
              ? `${p.workflow} is not a workflow with on: dispatch`
              : !issue || (issue.pull && !isHuman)
                ? `#${p.issue} is not an issue`
                : held
                  ? `a live run holds #${p.issue}`
                  : undefined;
    return reason === undefined ? [] : proposed.map((proposal): Applied => ({ proposal, ok: false, reason }));
  });

export const startProposedRun = (
  graph: Graph,
  run: Pick<Run, 'id'>,
  p: Extract<Proposal, { kind: 'run' }>,
  seed?: Pick<Run, 'onto' | 'feedback' | 'replyTo' | 'meta' | 'checkout' | 'reported' | 'answers'>,
  at?: string
) =>
  Effect.gen(function* () {
    const w = graph.workflows[p.workflow]!;
    const subject = makeSubject((yield* Subjects).tracker, p.issue);
    const store = yield* Store;
    yield* store
      .lock(`issue-${p.issue}`)
      .pipe(Effect.retry({ while: e => e.cause instanceof LockHeldError, schedule: Schedule.spaced('20 millis') }));
    if (
      (yield* store.list()).some(
        r => isRunOn(r, p.issue) && r.workflow === p.workflow && !isRunDone(r) && r.id !== run.id
      )
    )
      return undefined;
    for (let tries = 0; tries < (at ? 1 : 3); tries++) {
      const child: Run = {
        ...begin(
          w,
          { ...makeRunStart(w, subject, at ?? new Date().toISOString()), ...seed },
          w.steps.find(s => s.name === p.step)
        ),
        parent: run.id,
        ...seed,
      };
      const started = yield* startRun(child);
      if (started) return yield* Effect.as(callStatusHooks(graph, started), started);
      yield* Effect.sleep('1 millis');
    }
    return undefined;
  }).pipe(Effect.scoped);

export const findResumedStart = (runs: readonly Run[], w: Workflow, issue: number, restart?: string) => {
  const last = runs
    .filter(r => isRunOn(r, issue) && r.workflow === w.name)
    .toSorted((a, b) => a.started.localeCompare(b.started))
    .at(-1);
  const from = restart ?? (last?.status === 'stopped' && last.retried ? last.step : undefined);
  const kept = from !== undefined && last;
  return {
    step: from,
    ...(kept && kept.reported && { reported: kept.reported }),
    ...(kept && kept.answers && { answers: kept.answers }),
  };
};

const findRecipient = (graph: Graph, runs: readonly Run[], issue: number, call: VerbCall) =>
  runs.find(
    r =>
      isRunOn(r, issue) &&
      !isRunDone(r) &&
      (call.source.origin === 'run' || isParked(r) || isDeliveredTo(graph, r.workflow, { kind: 'comment' }))
  );

export const pickCallRun = (graph: Graph, call: VerbCall, stored?: Run) =>
  Effect.gen(function* () {
    const runs = (yield* Effect.flatMap(Store, s => s.list())).filter(r => r.id !== call.source.actor);
    const named = call.run === undefined ? undefined : runs.find(r => r.id === call.run);
    const issue = call.issue ?? (named && readIssueNumber(named.subject));
    if (issue === undefined) return { why: `no run ${call.run}` };
    if (!call.source.trusted) return { why: `${call.source.actor} may not ${call.verb}` };
    const event = makeCallEvent(call, issue);
    const target = pickVerbTarget(graph, runs, event, findRouter(graph)?.name, named ?? stored);
    if (target && 'why' in target) return { why: target.why };
    const run = isCommand(event) ? target?.run : (named ?? stored ?? findRecipient(graph, runs, issue, call));
    return run && !isRunDone(run) ? { issue, run } : { issue };
  });

export const queueVerbCall = (run: Run, call: VerbCall, meta?: Run['meta']) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const trace = yield* Stream.runCollect(store.read(run.id));
    if (!trace.some(t => 'call' in t && t.call.id === call.id))
      yield* store.trace(run.id, { at: call.at, step: run.step, call, ...(meta && { meta }) });
  });
