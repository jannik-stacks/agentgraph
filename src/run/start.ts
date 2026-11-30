import { Effect, Stream } from 'effect';
import type { AgentProposal, Proposal } from '../proposal.ts';
import { findSubjects, readSubject, Subjects, writeSubject } from '../subjects.ts';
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
import { findAppliedBefore, getOperationKey, writeOnce, useRunLink } from './settle.ts';
import { findRouter, isDeliveredTo, isInScope, isRetro } from './events.ts';
import { isCommand, makeCallEvent, pickVerbTarget } from '../verbs.ts';
import { type Run, type RunRecord, type TrackerError } from '../types.ts';

const formatIssueLinks = (t: Pick<Issue, 'stacksOn' | 'dependsOn'>) =>
  [
    ...(t.stacksOn === undefined ? [] : [`Stacks on #${t.stacksOn}`]),
    ...(t.dependsOn ?? []).map(n => `Depends on #${n}`),
  ].join('\n');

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

export const isPart = (p: IssueProposal): p is Extract<IssueProposal, { relation: 'part' }> => p.relation === 'part';

const deepest = 3;

const findIssueDepth = (n: number, above = 0): Effect.Effect<number, TrackerError, Subjects> =>
  readSubject(n).pipe(
    Effect.flatMap(t =>
      t.parent === undefined || above >= deepest ? Effect.succeed(above) : findIssueDepth(t.parent, above + 1)
    )
  );

export const createIssues = (w: Workflow, run: Run, children: IssueProposal[]) =>
  Effect.gen(function* () {
    if (children.length === 0) return [];
    const { tracker } = yield* Subjects;
    const n = readIssueNumber(run.subject);
    const issue = yield* readSubject(n);
    const depth = yield* findIssueDepth(n);
    const open = new Map((yield* findSubjects({ state: 'open' })).map(t => [t.title.trim().toLowerCase(), t.number]));
    const keys = children.map((p, i) => getOperationKey(run, n, p, `file:${i}`));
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
        ? formatIssueLinks({
            ...(p.stacks_on !== undefined && { stacksOn: numbers[p.stacks_on - 1]! }),
            dependsOn: (p.depends_on ?? []).map(k => numbers[k - 1]!),
          })
        : `Found while working on #${n}`;
      const same = isPart(p) ? undefined : open.get(p.title.trim().toLowerCase());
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
      yield* startRun(begin(w, makeRunStart(w, makeSubject(tracker, k), new Date().toISOString())));
    }
    return applied;
  }).pipe(useRunLink(run));

export const readFiledIssues = () =>
  Effect.map(findSubjects({ state: 'open' }), open => {
    const listed = open.filter(t => t.labels.some(l => l === 'follow-up' || l === 'graph'));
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
    const issue = (yield* findSubjects({ state: 'open' })).find(t => t.number === p.issue);
    const held = (yield* Effect.flatMap(Store, s => s.list())).some(
      r => isRunOn(r, p.issue) && !isRunDone(r) && r.id !== run.id
    );
    const reason =
      proposed.length > 1
        ? 'propose one run at a time'
        : !w
          ? `the graph has no workflow ${p.workflow}`
          : !isHuman && !w.on.dispatch
            ? `${p.workflow} is not a workflow with on: dispatch`
            : !issue || issue.pull
              ? `#${p.issue} is not an open issue`
              : !isInScope(graph, issue)
                ? `#${p.issue} is outside the graph milestone`
                : held
                  ? `a live run holds #${p.issue}`
                  : undefined;
    return reason === undefined ? [] : proposed.map((proposal): Applied => ({ proposal, ok: false, reason }));
  });

export const startProposedRun = (
  graph: Graph,
  run: Pick<Run, 'id'>,
  p: Extract<Proposal, { kind: 'run' }>,
  seed?: Pick<Run, 'onto' | 'feedback' | 'replyTo' | 'meta' | 'checkout'>
) =>
  Effect.gen(function* () {
    const w = graph.workflows[p.workflow]!;
    const subject = makeSubject((yield* Subjects).tracker, p.issue);
    for (let tries = 0; tries < 3; tries++) {
      const child: Run = {
        ...begin(
          w,
          makeRunStart(w, subject, new Date().toISOString()),
          w.steps.find(s => s.name === p.step)
        ),
        parent: run.id,
        ...seed,
      };
      const started = yield* startRun(child);
      if (started) return started;
      yield* Effect.sleep('1 millis');
    }
    return undefined;
  });

const findRecipient = (graph: Graph, issue: number, call: VerbCall) =>
  Effect.flatMap(Store, s =>
    s.list().pipe(
      Effect.map(rs =>
        rs.filter(
          r =>
            isRunOn(r, issue) &&
            !isRunDone(r) &&
            r.id !== call.source.actor &&
            (call.source.origin === 'run' || isDeliveredTo(graph, r.workflow, { kind: 'comment' }))
        )
      ),
      Effect.map(rs => rs.find(r => !isRetro(graph, r)) ?? rs[0])
    )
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
    const run = isCommand(event) ? target?.run : (named ?? stored ?? (yield* findRecipient(graph, issue, call)));
    return run && !isRunDone(run) ? { issue, run } : { issue };
  });

export const queueVerbCall = (run: Run, call: VerbCall, meta?: Run['meta']) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const trace = yield* Stream.runCollect(store.read(run.id));
    if (!trace.some(t => 'call' in t && t.call.id === call.id))
      yield* store.trace(run.id, { at: call.at, step: run.step, call, ...(meta && { meta }) });
  });
