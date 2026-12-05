import { Effect, Schema } from 'effect';
import { context, formatEventLine, getEvents } from '../context.ts';
import { type Workflow, getStepReturns, isRunDone, removeThreads, formatParagraphs } from '../workflow.ts';
import { Sandbox } from '../sandbox.ts';
import { type Graph, makeRunGraph } from '../folder.ts';
import { type Event, findAnswered, findAnsweredKey, formatEventKey, type Issue } from '../event.ts';
import { readSubject } from '../subjects.ts';
import { findAnswerer, readIssueWithPull, runSessionHooks, writeReceivedEvents } from './events.ts';
import { formatFailure, makeAgentSessionSpec, runSession, type Services } from './execute.ts';
import { writeAppliedTrace, writeProposals, useRunLink } from './settle.ts';
import { parseProposals, proposalExamples } from './attempt.ts';
import { createSubjects } from './start.ts';
import { type AgentProposal, Drafted, type Proposal } from '../proposal.ts';
import { runDraftHooks } from './live.ts';
import { SessionStop } from '../schemas.ts';
import { type Run } from '../types.ts';
import { type StoreError, Store } from '../store.ts';

const shapes: Partial<Record<AgentProposal['kind'], string>> = {
  comment: proposalExamples.comment.split('\n')[0]!.replace(/}$/, ',"under":"<id of the comment you answer>"}'),
  issue: proposalExamples.issue.split('\n')[1]!.replace(/}$/, ',"under":"<id of the comment that asked for it>"}'),
  back: proposalExamples.back,
};

type Answerer = NonNullable<ReturnType<typeof findAnswerer>>;

const runAsideSession = (
  w: Workflow,
  { wait, to, agent }: Answerer,
  run: Run,
  graph: Graph,
  remarks: readonly Event[],
  pr: (Issue & { pull: NonNullable<Issue['pull']> }) | undefined
) =>
  Effect.gen(function* () {
    const step = wait ?? to;
    const open = pr?.state === 'open' && !isRunDone(run);
    const ref = pr ? (pr.state === 'open' ? pr.pull.branch : pr.pull.base) : run.checkout?.base;
    const kinds: AgentProposal['kind'][] = [
      ...getStepReturns(to, graph.agents).filter(k => k === 'comment' || k === 'issue'),
      ...(open ? (['back'] as const) : []),
    ];
    const tooled = graph.agents[agent]!.tools.some(name => Object.hasOwn(graph.registry.tools, name));
    const drafting: AgentProposal['kind'][] = ['comment', 'issue', ...(open ? (['back'] as const) : [])];
    const kept = run.sessions[to.name];
    const work = yield* Effect.flatMap(Sandbox, s => s.checkout(ref ? { from: ref } : {}, graph));
    const t = yield* readIssueWithPull(w, run);
    if (!kept) yield* writeReceivedEvents(run, getEvents(t));
    const text = remarks
      .map(m =>
        m.comment?.path
          ? formatEventLine({ ...m, comment: { ...m.comment, under: formatEventKey(m.issue, m) } })
          : `id ${formatEventKey(m.issue, m)}, ${formatEventLine(m)}`
      )
      .join('\n\n');
    const ask = (whole: boolean) =>
      formatParagraphs([
        whole && [w.body, context(t)].join('\n\n'),
        `A person said this on #${run.subject.id}${pr ? ` or its pull request #${pr.number}` : ''}${open ? ` while the run waits at ${step.name}` : ''}:\n\n${text}`,
        `This checkout is ${open ? 'the pull request head' : (ref ?? 'the base branch')}; anything you change here is thrown away.`,
        `Decide from what they said what it needs: a reply, separate work in a follow-up issue, a change to this code, or nothing. Saying nothing is fine: then ${tooled ? 'call no tool' : 'propose an empty list'}.`,
        open
          ? 'When it asks for a change to this code, or you find one is needed, propose back with why.'
          : pr
            ? `The run has ended and #${pr.number} is ${pr.state}, so code can no longer change there.`
            : 'The run has ended, so code can no longer change from here.',
        (tooled || kinds.includes('issue')) && 'The engine adds a link to each issue you file to your reply.',
        tooled
          ? 'Use your tools: comment with under set to the id of the comment you answer, issue with relation follow-up and under set to the id of the comment that asked for it, back with why.'
          : `End your reply with a fenced agentgraph block holding a JSON array of proposals:\n${kinds.map(k => shapes[k]).join('\n')}`,
      ]);
    const harness = graph.agents[agent]!.harness;
    const first = remarks[0];
    const aside = first?.comment?.id
      ? {
          issue: first.issue,
          comment: first.comment.id,
          ...(first.comment.path !== undefined && { review: true as const }),
        }
      : {};
    const spec = makeAgentSessionSpec(graph, agent, { dir: work.dir });
    const tools = open && tooled ? [...new Set([...spec.tools, 'workflow.back'])] : spec.tools;
    const talk = (prompt: string, fresh: string, resume?: (typeof run.sessions)[string], fork?: boolean) =>
      Effect.flatMap(
        runSession(
          graph,
          run.id,
          step.name,
          {
            ...spec,
            tools,
            limits: { ...graph.limits, ...to.limits },
            prompt,
            ...(resume && { resume }),
            ...(fork && { fork: true as const }),
          },
          { aside, fresh, from: work.input }
        ),
        r =>
          r.ended === 'stop'
            ? Effect.succeed(r)
            : new SessionStop({ reason: 'provider', detail: `aside ended ${r.ended} (exit ${r.exit ?? 0})` })
      );
    const refuse = (p: Drafted, allowed: readonly string[]) =>
      !allowed.includes(p.kind)
        ? [`${to.name} may not propose ${p.kind} here`]
        : p.kind === 'issue' && (!('relation' in p) || p.relation !== 'follow-up')
          ? [
              `an aside files follow-up issues, not ${'relation' in p ? `${p.relation} issues` : 'issues without relation'}`,
            ]
          : (p.kind === 'comment' || p.kind === 'issue') && !findAnswered(run, 'under' in p ? p.under : undefined)
            ? [`${p.kind}: ${('under' in p && p.under) || 'no under'} is not the id of one of these comments`]
            : [];
    const check = (r: Effect.Success<ReturnType<typeof talk>>) =>
      Effect.map(runDraftHooks(graph, { ...run, attempt: r.key }), drafts => {
        const parsed = parseProposals(r.final, !tooled, r.output);
        const drafted = drafts.flatMap(d => (Schema.is(Drafted)(d.draft) ? [d.draft] : []));
        const refused = [
          ...parsed.proposals.flatMap(p => refuse(p, kinds)),
          ...drafted.flatMap(p => refuse(p, drafting)),
        ];
        return { proposals: [...parsed.proposals, ...drafted], problems: [...parsed.problems, ...refused] };
      });
    let r = yield* talk(ask(!kept), ask(true), kept, !!kept);
    let checked = yield* check(r);
    if (checked.problems.length > 0 && r.id !== undefined) {
      const fix = `The engine refused your proposals and applied none of them:\n${checked.problems.map(p => `- ${p}`).join('\n')}\n\n${tooled ? 'Make all your tool calls again, corrected.' : 'Reply again with the whole corrected agentgraph block.'}`;
      r = yield* talk(fix, `${ask(true)}\n\n${fix}`, { id: r.id, home: r.home, ...(harness && { harness }) });
      checked = yield* check(r);
    }
    if (checked.problems.length > 0)
      return yield* new SessionStop({ reason: 'provider', detail: checked.problems.join('\n') });
    const { proposals } = checked;
    const back = proposals.find(p => p.kind === 'back');
    const landed = yield* Effect.gen(function* () {
      const issues = proposals.filter(p => 'relation' in p);
      const filed = yield* createSubjects(graph, w, run, issues, true);
      if (filed.some(a => !a.ok)) return filed;
      const answers = (p: Drafted) => findAnsweredKey(run, 'under' in p ? p.under : undefined);
      const links =
        tooled || kinds.includes('comment')
          ? filed.map((a, i) => ({ id: answers(issues[i]!), body: `#${a.proposal.kind === 'issue' ? a.id : a.issue}` }))
          : [];
      const parts = [
        ...proposals.flatMap(p => (p.kind === 'comment' ? [{ id: answers(p), body: p.body }] : [])),
        ...links,
      ];
      const replies: Proposal[] = [...new Set(parts.map(p => p.id))].map(id => ({
        kind: 'comment',
        body: parts.flatMap(p => (p.id === id ? [p.body] : [])).join('\n\n'),
        ...(id !== undefined && { under: id }),
      }));
      return [...filed, ...(yield* writeProposals(run, replies, pr?.number))];
    }).pipe(useRunLink(run, r.id));
    yield* writeAppliedTrace(run.id, step.name, landed);
    const missed = landed.filter(a => !a.ok);
    if (missed.length > 0)
      return yield* new SessionStop({
        reason: 'provider',
        detail: missed.map(a => `${a.proposal.kind}: ${a.reason ?? 'not applied'}`).join('\n'),
      });
    const answered = landed.length > 0 ? removeThreads(run) : run;
    if (!back || r.id === undefined) return { run: answered };
    const sessions = {
      ...run.sessions,
      [to.name]: { id: r.id, home: r.home, harness, ...(kept?.newsCursor && { newsCursor: kept.newsCursor }) },
    };
    return { run: { ...answered, sessions }, outcome: { kind: 'back', why: back.why } as const };
  }).pipe(Effect.scoped);

export const runAside = (
  graph: Graph,
  w: Workflow,
  run: Run,
  remarks: readonly Event[],
  pr: Parameters<typeof runAsideSession>[5],
  wake: (r: Run) => Effect.Effect<Run, StoreError, Services>
) =>
  Effect.gen(function* () {
    const found = findAnswerer(w, run.step);
    if (!found) return { run, why: `no step of ${w.name} answers comments` };
    const { labels, events } = yield* readSubject(run.subject);
    const hooked = yield* runSessionHooks(makeRunGraph(graph, run), run, { labels, events });
    const why = hooked.call?.input.why;
    if (why !== undefined) return { run: hooked.run, why };
    yield* Effect.flatMap(Store, s => s.put(hooked.run));
    const woken = yield* wake(hooked.run);
    return yield* runAsideSession(w, found, woken, makeRunGraph(graph, woken), remarks, pr).pipe(
      Effect.catch((e): Effect.Effect<{ run: Run; why: string } | { run: Run; failed: string }, StoreError> =>
        e._tag === 'StoreError'
          ? Effect.fail(e)
          : e._tag === 'SessionStop' && e.reason === 'budget'
            ? Effect.succeed({ run: woken, why: e.detail ?? e.reason })
            : Effect.as(Effect.logError(`aside of run ${run.id}`, e), { run: woken, failed: formatFailure(e) })
      )
    );
  });
