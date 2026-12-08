import { Effect, Schema } from 'effect';
import { type Workflow, isRunDone, makePendingReplies, formatParagraphs } from '../workflow.ts';
import { Sandbox } from '../sandbox.ts';
import { type Graph, makeRunGraph } from '../folder.ts';
import { type VerbCall } from '../event.ts';
import { type Issue } from '../plugins/events.ts';
import { getEvents, readContext, readSubject } from '../subjects.ts';
import { findAnswerer, getReplyKey, readIssueWithPull, writeReceivedEvents } from './events.ts';
import { formatFailure, makeAgentSessionSpec, runSession, type Services } from './execute.ts';
import { writeAppliedTrace, writeProposals, runAdmission, useRunLink } from './settle.ts';
import { EngineProposal } from '../proposal.ts';
import { runDraftHooks } from './live.ts';
import { SessionStop } from '../schemas.ts';
import { type Run } from '../record.ts';
import { type StoreError } from '../store.ts';

type Answerer = NonNullable<ReturnType<typeof findAnswerer>>;

const runAsideSession = (
  w: Workflow,
  { wait, to, agent }: Answerer,
  run: Run,
  graph: Graph,
  remarks: readonly VerbCall[],
  pr: (Issue & { pull: NonNullable<Issue['pull']> }) | undefined
) =>
  Effect.gen(function* () {
    const step = wait ?? to;
    const open = pr?.state === 'open' && !isRunDone(run);
    const ref = pr ? (pr.state === 'open' ? pr.pull.branch : pr.pull.base) : run.checkout?.base;
    const kept = run.sessions[to.name];
    const work = yield* Effect.flatMap(Sandbox, s => s.checkout(ref ? { from: ref } : {}, graph));
    const t = yield* readIssueWithPull(graph, run);
    if (!kept) yield* writeReceivedEvents(run, getEvents(t));
    const text = yield* readContext(run.subject, {
      read: t,
      remarks,
      aside: {
        open,
        step: step.name,
        ...(ref !== undefined && { ref }),
        ...(pr && { pr: { number: pr.number, state: pr.state } }),
      },
    });
    const ask = (whole: boolean) => formatParagraphs([whole && [w.body, text.context].join('\n\n'), text.header]);
    const harness = graph.agents[agent]!.harness;
    const first = remarks[0];
    const aside = first?.input.comment ? { issue: first.on ?? first.issue ?? 0, id: first.input.comment } : {};
    const spec = makeAgentSessionSpec(graph, agent, { dir: work.dir });
    const refused = new Set(['ask', 'push', 'run', 'tell', ...(open ? [] : ['back'])]);
    const talk = (prompt: string, fresh: string, resume?: (typeof run.sessions)[string], fork?: boolean) =>
      Effect.flatMap(
        runSession(
          graph,
          run.id,
          step.name,
          {
            ...spec,
            tools: open ? [...new Set([...spec.tools, 'workflow.back'])] : spec.tools,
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
    const check = (r: Effect.Success<ReturnType<typeof talk>>) =>
      Effect.map(
        runDraftHooks(graph, { ...run, attempt: r.key }, { aside: to.name, ...(pr && { to: pr.number }) }),
        ({ drafts, verdict, plan }) => {
          const drafted = drafts.map(d => d.draft).filter(Schema.is(EngineProposal));
          const foreign = drafted.filter(p => refused.has(p.kind));
          return {
            plan,
            back: drafted.find(p => p.kind === 'back'),
            problems: [...foreign.map(p => `${to.name} may not propose ${p.kind} here`), ...verdict.problems],
          };
        }
      );
    let r = yield* talk(ask(!kept), ask(true), kept, !!kept);
    let checked = yield* check(r);
    if (checked.problems.length > 0 && r.id !== undefined) {
      const fix = `The engine refused your proposals and applied none of them:\n${checked.problems.map(p => `- ${p}`).join('\n')}\n\nMake all your tool calls again, corrected.`;
      r = yield* talk(fix, `${ask(true)}\n\n${fix}`, { id: r.id, home: r.home, ...(harness && { harness }) });
      checked = yield* check(r);
    }
    if (checked.problems.length > 0)
      return yield* new SessionStop({ reason: 'provider', detail: checked.problems.join('\n') });
    const { applied: landed } = yield* writeProposals(run, [], checked.plan).pipe(useRunLink(run, r.id));
    yield* writeAppliedTrace(run.id, step.name, landed);
    const missed = landed.filter(a => !a.ok);
    if (missed.length > 0)
      return yield* new SessionStop({
        reason: 'provider',
        detail: missed.map(a => `${a.proposal.kind}: ${a.reason ?? 'not applied'}`).join('\n'),
      });
    const answeredKeys = checked.plan.flatMap(item =>
      item.answers && landed.some(a => a.ok && a.operation === getReplyKey(run.id, item.answers)) ? [item.answers] : []
    );
    const answered = landed.length > 0 ? makePendingReplies(run, answeredKeys) : run;
    if (!checked.back || r.id === undefined) return { run: answered };
    const sessions = {
      ...run.sessions,
      [to.name]: { id: r.id, home: r.home, harness, ...(kept?.newsCursor && { newsCursor: kept.newsCursor }) },
    };
    return { run: { ...answered, sessions }, outcome: { kind: 'back', why: checked.back.why } as const };
  }).pipe(Effect.scoped);

export const runAside = (
  graph: Graph,
  w: Workflow,
  run: Run,
  remarks: readonly VerbCall[],
  pr: Parameters<typeof runAsideSession>[5],
  wake: (r: Run) => Effect.Effect<Run, StoreError, Services>
) =>
  Effect.gen(function* () {
    const found = findAnswerer(w, run.step);
    if (!found) return { run, why: `no step of ${w.name} answers comments` };
    const { labels, events } = yield* readSubject(run.subject);
    const hooked = yield* runAdmission(makeRunGraph(graph, run), run, { labels, events });
    if (hooked.why !== undefined) return { run: hooked.run, why: hooked.why };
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
