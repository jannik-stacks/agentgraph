import { Effect } from 'effect';
import { context, getEvents } from '../context.ts';
import { type Workflow, getStepReturns, isRunDone, removeThreads, formatParagraphs } from '../workflow.ts';
import { Sandbox } from '../sandbox.ts';
import type { Graph } from '../folder.ts';
import type { Event, Issue } from '../event.ts';
import { readIssueWithPull, writeReceivedEvents } from './events.ts';
import { makeAgentSessionSpec, runSession } from './execute.ts';
import { writeAppliedTrace, writeProposals, useRunLink } from './settle.ts';
import { findUngranted, parseProposals, proposalExamples } from './attempt.ts';
import { createIssues, type IssueProposal } from './start.ts';
import type { Proposal } from '../proposal.ts';
import { SessionStop, type Run } from '../types.ts';

export const runAside = (
  w: Workflow,
  run: Run,
  graph: Graph,
  text: string,
  pr: Issue & { pull: NonNullable<Issue['pull']> },
  m: Event
) =>
  Effect.gen(function* () {
    const step = w.steps.find(s => s.name === run.step)!;
    const to = w.steps.find(s => s.name === step.back?.to) ?? step;
    if (!('agent' in to.does))
      return yield* new SessionStop({ reason: 'provider', detail: 'this wait step has no answering session' });
    const returns = getStepReturns(to, graph.agents);
    const head = pr.state === 'open';
    const open = head && !isRunDone(run);
    const ref = head ? pr.pull.branch : pr.pull.base;
    const kept = run.sessions[to.name];
    const work = yield* Effect.flatMap(Sandbox, s => s.checkout(ref, undefined, undefined, graph));
    const t = yield* readIssueWithPull(w, run, graph);
    if (!kept) yield* writeReceivedEvents(run, getEvents(t));
    const ask = (whole: boolean) =>
      formatParagraphs([
        whole && [w.body, context(t)].join('\n\n'),
        `A human said this on the pull request${open ? ` while it waits at ${step.name}` : ''}:\n\n${text}`,
        `This checkout is ${head ? 'the pull request head' : ref}; anything you change here is thrown away.`,
        'Decide from what it says what it needs. Saying nothing is fine: then propose nothing.',
        open
          ? 'When it asks for a change, or you find one is needed, propose back with why.'
          : `This run has ended and #${pr.number} is ${pr.state}, so code can no longer change there.`,
        `End your reply with a fenced agentgraph block holding a JSON array of proposals:\n${[
          ...returns.flatMap(k => (k === 'back' || k === 'ask' ? [] : [proposalExamples[k]])),
          ...(open ? [proposalExamples.back] : []),
        ].join('\n')}`,
      ]);
    const harness = graph.agents[to.does.agent]!.harness;
    const r = yield* runSession(
      graph,
      run.id,
      step.name,
      {
        ...makeAgentSessionSpec(graph, to.does.agent, { dir: work.dir }),
        limits: { ...graph.limits, ...to.limits },
        prompt: ask(!kept),
        ...(kept && { resume: kept, fork: true as const }),
      },
      {
        aside:
          m.source === undefined && m.comment?.id
            ? { issue: m.issue, comment: m.comment.id, ...(m.comment.path !== undefined && { review: true as const }) }
            : {},
        fresh: ask(true),
        from: work.input,
      }
    );
    if (r.ended !== 'stop')
      return yield* new SessionStop({ reason: 'provider', detail: `aside ended ${r.ended} (exit ${r.exit ?? 0})` });
    const { proposals, problems } = parseProposals(r.final, true, r.output);
    const ungranted = findUngranted(to.name, proposals, [...returns, 'ask', 'back']);
    if (ungranted.length > 0) return yield* new SessionStop({ reason: 'provider', detail: ungranted.join('\n') });
    const back = open ? proposals.find(p => p.kind === 'back') : undefined;
    const landed = yield* Effect.gen(function* () {
      const filed = yield* createIssues(
        w,
        run,
        proposals.filter((p): p is IssueProposal => p.kind === 'issue')
      );
      const rest = proposals.flatMap((p): Proposal[] =>
        p.kind === 'issue' || p.kind === 'back' || p.kind === 'ask' ? [] : [p]
      );
      return [...filed, ...(yield* writeProposals(run, rest, pr.number))];
    }).pipe(
      useRunLink(run, r.id),
      Effect.catchTag('TrackerError', e =>
        back ? Effect.as(Effect.logWarning(`aside reply of run ${run.id}`, e), []) : e
      )
    );
    if (!back && (problems.length > 0 || landed.length > 0) && !landed.some(a => a.ok))
      return yield* new SessionStop({ reason: 'provider', detail: 'no aside reply landed' });
    const refused = proposals.flatMap(proposal =>
      proposal.kind === 'back' && !open ? [{ proposal, ok: false, reason: 'the run has ended' }] : []
    );
    yield* writeAppliedTrace(run.id, step.name, [...landed, ...refused]);
    const answered = landed.some(a => a.ok) ? removeThreads(run) : run;
    if (!back || r.id === undefined) return { run: answered };
    const sessions = {
      ...run.sessions,
      [to.name]: { id: r.id, home: r.home, harness, ...(kept?.newsCursor && { newsCursor: kept.newsCursor }) },
    };
    return { run: { ...answered, sessions }, outcome: { kind: 'back', why: back.why } as const };
  }).pipe(Effect.scoped);
