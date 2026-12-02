import { Effect } from 'effect';
import { context, getEvents } from '../context.ts';
import { type Workflow, getStepReturns, removeThreads, formatParagraphs } from '../workflow.ts';
import { Sandbox } from '../sandbox.ts';
import type { Graph } from '../folder.ts';
import type { Event, Issue } from '../event.ts';
import { readIssueWithPull, writeReceivedEvents } from './events.ts';
import { makeAgentSessionSpec, runSession } from './execute.ts';
import { writeAppliedTrace, writeProposals, useRunLink } from './settle.ts';
import { findUngranted, parseProposals, proposalExamples } from './attempt.ts';
import { SessionStop, type Run } from '../types.ts';

export const runAside = (
  w: Workflow,
  run: Run,
  graph: Graph,
  text: string,
  pull: NonNullable<Issue['pull']>,
  number: number,
  m: Event
) =>
  Effect.gen(function* () {
    const step = w.steps.find(s => s.name === run.step)!;
    const to = w.steps.find(s => s.name === step.back?.to);
    if (!to || !('agent' in to.does))
      return yield* new SessionStop({ reason: 'provider', detail: 'this wait step has no answering session' });
    const returns = getStepReturns(to, graph.agents);
    const comments = returns.includes('comment');
    const kept = run.sessions[to.name];
    const work = yield* Effect.flatMap(Sandbox, s => s.checkout(pull.branch, undefined, undefined, graph));
    const t = yield* readIssueWithPull(w, run, graph);
    if (!kept) yield* writeReceivedEvents(run, getEvents(t));
    const ask = (whole: boolean) =>
      formatParagraphs([
        whole && [w.body, context(t)].join('\n\n'),
        `A human said this on the pull request while it waits at ${step.name}:\n\n${text}`,
        'This checkout is the pull request head; anything you change here is thrown away.',
        comments
          ? 'Answer with a comment. When it asks for a change, or you find one is needed, also propose back with why.'
          : 'When it asks for a change, or you find one is needed, propose back with why.',
        `End your reply with a fenced agentgraph block holding a JSON array of proposals:\n${[...(comments ? [proposalExamples.comment] : []), proposalExamples.back].join('\n')}`,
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
    const back = proposals.find(p => p.kind === 'back');
    const landed = yield* writeProposals(
      run,
      proposals.filter(p => p.kind === 'comment'),
      number
    ).pipe(
      useRunLink(run, r.id),
      Effect.catchTag('TrackerError', e =>
        back ? Effect.as(Effect.logWarning(`aside reply of run ${run.id}`, e), []) : e
      )
    );
    if (!back && (problems.length > 0 || proposals.length > 0) && !landed.some(a => a.ok))
      return yield* new SessionStop({ reason: 'provider', detail: 'no aside reply landed' });
    yield* writeAppliedTrace(run.id, step.name, landed);
    const answered = landed.some(a => a.ok) ? removeThreads(run) : run;
    if (!back || r.id === undefined) return { run: answered };
    const sessions = {
      ...run.sessions,
      [to.name]: { id: r.id, home: r.home, harness, ...(kept?.newsCursor && { newsCursor: kept.newsCursor }) },
    };
    return { run: { ...answered, sessions }, outcome: { kind: 'back', why: back.why } as const };
  }).pipe(Effect.scoped);
