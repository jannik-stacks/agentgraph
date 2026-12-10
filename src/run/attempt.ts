import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Schema, Effect } from 'effect';
import { EngineProposal, type Push } from '../proposal.ts';
import { formatSqueezed } from '../context.ts';
import {
  type Step,
  type Workflow,
  formatTemplate,
  getStepTools,
  getStepsTogether,
  isQuiet,
  makePendingReplies,
  formatParagraphs,
} from '../workflow.ts';
import { Sandbox, sandboxPaths } from '../sandbox.ts';
import type { Graph } from '../folder.ts';
import { pickUsed } from '../trace.ts';
import { findSubjects, getEvents, readContext, type TrackerError } from '../subjects.ts';
import { Store, StoreError, writeFileAtomic } from '../store.ts';
import { type Applied, type VerbCall } from '../event.ts';
import {
  pickNewest,
  readIssueWithPull,
  readCallOutcome,
  readQueuedOutcome,
  writeReceivedEvents,
  writeHandled,
  queueVerbCall,
  waitForCall,
  isDeliveredTo,
} from './events.ts';
import { readTotal } from './totals.ts';
import { runDraftHooks } from './live.ts';
import type { FreezeDrafts } from '../requests.ts';
import type { Rpc } from 'effect/rpc';
import { findUndispatchable, pickCallRun, readOwner, startParts, startWorkflowRun } from './start.ts';
import { type Services, makeAgentSessionSpec, findReplay, startRunTools, runShell, runSession } from './execute.ts';
import { writeTraces, makeScriptEnv, tracesPrompt, runStepChecks, getFrozenPath, readFrozen } from './check.ts';
import { readCheckoutDiff, findFanOutItems, defaultEachMax } from './checkout.ts';
import {
  getOperationKey,
  findAppliedBefore,
  writeAppliedTrace,
  writeOnce,
  writeProposals,
  useRunLink,
} from './settle.ts';
import { formatReason, type Frozen, type Outcome, type Run, type RunRecord } from '../record.ts';
import { type Checkout, type Workspace } from '../types.ts';
import { type CheckResult } from '../result.ts';
import { type NewsCursor, SessionStop } from '../schemas.ts';
import { makeInfraError, type SandboxError } from '../exec.ts';

const findMarkedFiles = (diff: string) => {
  const files = new Set<string>();
  let file = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) file = line.replace(/^\+\+\+ (b\/)?/, '');
    else if (/^\+(<{7}|>{7})( |$)/.test(line)) files.add(file);
  }
  return [...files];
};

const writeInput = (run: Run, path: string, text: string) =>
  Effect.tryPromise(() => writeFile(path, text)).pipe(
    Effect.catch(e => Effect.logWarning(`input for run ${run.id}`, e))
  );

const formatCall = (m: VerbCall) => `@${m.source.actor}: ${m.input.text ?? m.input.why ?? ''}`;

const formatCalls = (news: string, calls: readonly VerbCall[]) =>
  calls.length ? formatParagraphs([news || '## New since you last looked', ...calls.map(formatCall)]) : news;

const writeNews = (run: Run, input: string, news: string, calls: readonly VerbCall[] = []) =>
  writeInput(run, join(input, 'news.md'), `${formatCalls(news, calls) || 'Nothing new yet.'}\n`);

const callCount = { calls: { op: 'count', of: ['call.id'] } } as const;

const fail = (problems: string[]) => ({
  outcome: { kind: 'failed', checks: [], proposals: [], problems } satisfies Outcome,
});

/** @internal */
export const pickTryOutcome = (o: {
  step: Step;
  run: Pick<Run, 'onto'>;
  proposals: readonly (typeof EngineProposal.Type)[];
  problems: string[];
  diff: string;
  verdict: NonNullable<Rpc.Success<typeof FreezeDrafts>['verdict']>;
  plan: (typeof Frozen.Type)['world']['plan'];
}) => {
  const { step, run, proposals, verdict: v } = o;
  if (!step.back && proposals.some(p => p.kind === 'back'))
    return fail([...o.problems, `${step.name} may not propose back`]);
  const marked = proposals.some(p => p.kind === 'push') ? findMarkedFiles(o.diff) : [];
  const problems = [...o.problems, ...(marked.length > 0 ? [`conflict markers left in ${marked.join(', ')}`] : [])];
  const ask = proposals.find(p => p.kind === 'ask');
  if (ask) return { outcome: { kind: 'ask', question: 'runner' in ask ? ask.runner : ask.question } satisfies Outcome };
  if (v.end) return fail(v.end.replace ? [...v.end.problems] : [...problems, ...v.problems, ...v.end.problems]);
  const pushes = proposals.flatMap((p): (typeof Push.Type)[] =>
    p.kind !== 'push' ? [] : [run.onto ? { ...p, onto: run.onto.sha, ...(run.onto.merge && { merge: true }) } : p]
  );
  const controls = proposals.filter(p => p.kind === 'run' || p.kind === 'tell');
  const world = { controls, pushes, plan: o.plan };
  return {
    world,
    back: proposals.find(p => p.kind === 'back'),
    problems: [...problems, ...v.problems],
    answered: !!v.answer,
  };
};

export const runScriptStep = (
  step: Step & { does: Extract<Step['does'], { run: string }> },
  run: Pick<RunRecord, 'id' | 'subject'>,
  given: Graph,
  work: Workspace & Partial<Pick<Checkout, 'base'>>
) =>
  Effect.gen(function* () {
    const graph = step.limits ? { ...given, limits: { ...given.limits, ...step.limits } } : given;
    const store = yield* Store;
    const started = Date.now();
    const { run: script, tools } = step.does;
    const replay = tools.length ? yield* findReplay(work.dir) : undefined;
    const { out, refused, reply } = yield* Effect.scoped(
      Effect.gen(function* () {
        const mcp = yield* startRunTools(graph, tools, {
          id: run.id,
          step: step.name,
          key: randomUUID().slice(0, 8),
          dir: work.dir,
          write: line => store.trace(run.id, line),
        });
        const env = makeScriptEnv(work, run.subject);
        const out = yield* runShell(script, graph, work.dir, env, 'none', replay ? undefined : mcp);
        const { refused, reply } =
          replay && mcp ? yield* replay.take(out.output, mcp) : { refused: [], reply: out.output };
        return { out, refused, reply };
      })
    );
    const result: CheckResult = {
      check: step.name,
      pass: out.code === 0,
      ...(out.code !== 0 && { findings: formatSqueezed(out.output) }),
      ms: Date.now() - started,
    };
    const log = yield* store.log(out.output, result.pass);
    yield* store.addChecks(run.id, {
      at: new Date().toISOString(),
      step: step.name,
      check: result,
      version: graph.sha.slice(0, 12),
      usd: 0,
      exit: out.code,
      ...pickUsed(out),
      ...(log && { log }),
    });
    return { result, refused, reply };
  });

export const runAttempt = (
  w: Workflow & Required<Pick<Workflow, 'base'>>,
  run: Run,
  given: Graph,
  work: Checkout,
  own?: string,
  list?: ReturnType<typeof findSubjects>
): Effect.Effect<
  { outcome: Outcome; run: Run; tree?: string } | { failure: TrackerError | SandboxError; run: Run; tree?: string },
  SandboxError | SessionStop | TrackerError | StoreError,
  Services
> =>
  Effect.gen(function* () {
    const store = yield* Store;
    const sandbox = yield* Sandbox;
    const step = w.steps.find(s => s.name === run.step)!;
    const together = getStepsTogether(w.steps, step.name);
    const graph = step.limits ? { ...given, limits: { ...given.limits, ...step.limits } } : given;
    let tree: string | undefined;
    const done = (outcome: Outcome, next = run) => ({ outcome, run: next, ...(tree !== undefined && { tree }) });
    const tools = getStepTools(step, graph.agents, w);
    const replying =
      tools.some(t => t.endsWith('.comment')) && run.replyTo !== undefined && Object.keys(run.sessions).length === 0;
    const before = replying ? yield* sandbox.readSnapshot({ work }) : undefined;
    const t = yield* readIssueWithPull(graph, run);
    yield* writeReceivedEvents(run, getEvents(t));
    const pulled = w.branch === undefined || t.issue.pull !== undefined || t.pull !== undefined;
    const base = run.stackBase?.branch ?? t.issue.pull?.base ?? formatTemplate(w.base, t.issue);
    const siblings = yield* store.list({ subject: run.subject });
    const held = pulled || siblings.some(r => r.workflow === w.name && r.status === 'done');
    const answering = replying && held;
    const alone = together.length === 1 && step.each === undefined;
    const reuse = 'agent' in step.does ? graph.agents[step.does.agent]!.session : undefined;
    const keeps = reuse === 'same' || (alone && reuse !== 'fresh');
    const kept = keeps ? run.sessions[step.name] : undefined;
    const looked = siblings.filter(r => r.started < run.started && isDeliveredTo(graph, r.workflow));
    const isFiling = (s: Step) => 'agent' in s.does && getStepTools(s, graph.agents).some(t => t.endsWith('.issue'));
    const text = yield* readContext(run.subject, {
      read: t,
      ...(!run.passed && together.some(isFiling) && { listing: yield* findSubjects({ state: 'open' }) }),
      run: {
        started: run.started,
        sessions: run.sessions,
        since: pickNewest(...looked.map(r => r.ended ?? r.started)) ?? '',
        base,
        ...(w.branch && { branch: own ?? formatTemplate(w.branch, t.issue) }),
        pulled,
        answering,
      },
      cursors: [kept ? (kept.newsCursor ?? { at: run.started }) : { at: '' }, { at: run.started }],
    });
    yield* writeInput(run, join(work.input, 'issue.md'), text.context);
    if ('wait' in step.does) return done({ kind: 'ask', question: text.ask ?? `${step.name} waits for a human` });

    const replies: { step: string; text: string; refused?: readonly string[] }[] = [];
    let tried = run;
    const takeCut = (cut: { outcome: Outcome; at: string; events: VerbCall[] }) =>
      Effect.gen(function* () {
        yield* writeHandled(tried, cut.events);
        return done(cut.outcome, tried);
      });
    let spoke: string | undefined;
    const land = (world: (typeof Frozen.Type)['world'], marked: Run, tree: string) =>
      Effect.gen(function* () {
        const { passed, ...unmarked } = marked;
        const reported = Object.fromEntries(together.map(({ name }) => [name, marked.reported?.[name] ?? '']));
        let tried: Run = unmarked;
        const runs = world.controls.filter(p => p.kind === 'run');
        const tells = yield* Effect.forEach(
          world.controls.filter(p => p.kind === 'tell'),
          (p, i) =>
            Effect.gen(function* () {
              const key = getOperationKey(tried, p.issue, p, `tell:${i}`);
              const prior = yield* findAppliedBefore(tried, key);
              const stored = prior?.id ? yield* store.get(prior.id) : undefined;
              const at = new Date().toISOString();
              const { kind: _kind, ...called } = p;
              const source = { origin: 'run', actor: run.id, trusted: true } as const;
              const { call, placed } = yield* readOwner(graph, { ...called, id: `tell-${key}`, at, source }, list);
              return { p, key, call, to: yield* pickCallRun(graph, call, stored ?? placed) };
            })
        );
        const refused = [
          ...(yield* findUndispatchable(graph, run, runs)),
          ...tells.flatMap(({ p, to }): Applied[] =>
            'run' in to && to.run
              ? []
              : [{ proposal: p, ok: false, reason: 'why' in to ? to.why : `no live run on #${p.issue} to tell` }]
          ),
        ];
        if (refused.length > 0) return done({ kind: 'failed', checks: [], proposals: refused, problems: [] }, tried);
        const delivered = yield* Effect.forEach(tells, ({ p, key, call, to }) => {
          const target = (to as { run: Run }).run;
          const named = call.verb === 'stop' ? call : { ...call, run: target.id };
          return writeOnce(
            tried,
            p.issue,
            key,
            Effect.as(queueVerbCall(target, named), { proposal: p, ok: true, id: target.id })
          );
        });
        const landed = yield* Effect.gen(function* () {
          const { applied, start } = yield* writeProposals(tried, world.pushes, world.plan, { work, tree });
          yield* startParts(graph, w, start);
          return applied;
        }).pipe(
          useRunLink(tried, spoke),
          Effect.catchTag('TrackerError', failure => Effect.succeed({ failure }))
        );
        if ('failure' in landed) return { failure: landed.failure, run: { ...tried, ...(passed && { passed }) }, tree };
        if (landed.some(a => a.ok)) {
          const answered = world.plan.flatMap((item, i) => {
            const key = getOperationKey(
              tried,
              Number(tried.subject.id),
              item.proposal,
              `land:${world.pushes.length + i}`
            );
            return item.answers && landed.some(a => a.ok && a.operation === key) ? [item.answers] : [];
          });
          tried = makePendingReplies(tried, answered);
        }
        if (tried.onto && landed.some(a => a.ok && a.proposal.kind === 'push')) {
          const { onto: _landed, ...rest } = tried;
          tried = rest;
        }
        const proposed = runs[0] && landed.every(a => a.ok) ? runs[0] : undefined;
        const child = proposed && (yield* startWorkflowRun(graph, proposed, { parent: tried.id }));
        const dispatched: Applied[] = !proposed
          ? []
          : child
            ? [{ proposal: proposed, ok: true, id: child.id }]
            : [{ proposal: proposed, ok: false, reason: 'a live run holds its issue or its run id was taken' }];
        const applied = [...landed, ...delivered, ...dispatched];
        const failed = [...landed, ...dispatched].filter(a => !a.ok);
        const waiting = child && { on: 'run' as const, id: child.id };
        yield* writeAppliedTrace(run.id, step.name, applied);
        return done(
          failed.length
            ? { kind: 'failed', checks: [], proposals: failed, problems: [] }
            : waiting
              ? { kind: 'ask', question: formatReason({ waiting })!, waiting }
              : { kind: 'pass', reported, ...(passed?.answered && { answered: true as const }) },
          tried
        );
      });
    if (run.passed) {
      const frozen = yield* readFrozen(store.getRunDir(run.id), run.attempt);
      tree = run.passed.tree;
      yield* sandbox.restoreWorkspace({ work, to: tree });
      return yield* land('findings' in frozen ? { controls: [], pushes: [], plan: [] } : frozen.world, run, tree);
    }
    const readInterrupt = (by: Run, news: string, input: string, issue = false) =>
      Effect.gen(function* () {
        const { queued: cut } = yield* readQueuedOutcome(graph, w, by, issue);
        if (cut?.outcome.kind !== 'answer') return cut;
        yield* writeNews(run, input, news, cut.events);
        return undefined;
      }).pipe(Effect.catch(e => Effect.as(Effect.logWarning(`interrupt for run ${run.id}`, e), undefined)));
    const runDir = store.getRunDir(run.id);
    const watch = (by: Run, news: string, input: string) =>
      Effect.gen(function* () {
        let counted: unknown;
        for (;;) {
          const { value } = yield* readTotal(runDir, callCount);
          const cut = value.calls === counted ? undefined : yield* readInterrupt(by, news, input);
          if (cut) return cut;
          counted = value.calls;
          yield* Effect.raceFirst(waitForCall(runDir), Effect.sleep('1 minute'));
        }
      }).pipe(Effect.catch(e => Effect.andThen(Effect.logWarning(`news for run ${run.id}`, e), Effect.never)));
    if ('run' in step.does) {
      const { result, refused, reply } = yield* runScriptStep({ ...step, does: step.does }, run, graph, work);
      if (!result.pass) return done({ kind: 'failed', checks: [result], proposals: [], problems: [] });
      replies.push({ step: step.name, text: reply, refused });
    } else {
      const brief = (member: Step & { does: { agent: string; skill?: string } }) =>
        Effect.gen(function* () {
          const agent = graph.agents[member.does.agent]!;
          const diff = member.back && !member.each ? yield* readCheckoutDiff(work) : '';
          if (agent.reads) yield* writeTraces(run.subject, run.id, work);
          const ending =
            'Act through your tools. The engine commits, pushes, opens pull requests and posts comments from your calls when the step passes, so do not commit, push or post to the tracker yourself.';
          const outside = [
            `People may comment while you work: ${sandboxPaths.input}/news.md holds what is new. Read it before you finish.`,
            agent.reads && tracesPrompt,
          ];
          const change =
            diff && `## The change on the branch\n\n\`\`\`\`diff\n${formatSqueezed(diff, 20_000)}\n\`\`\`\``;
          const prompt = formatParagraphs([
            text.request?.text,
            ...[member.does.skill, ...(graph.skills[member.does.skill ?? '']?.uses ?? [])].map(
              s => s && graph.skills[s]?.body
            ),
            w.body,
            text.request?.context,
            change,
            text.branch,
            member.back?.until && `Call back with a reason while this does not hold: ${member.back.until}`,
            member.checks.length > 0 &&
              `When you stop, the engine checks the change: ${member.checks
                .map(n => (graph.checks[n]?.run ? `${n} runs \`${graph.checks[n].run}\`` : n))
                .join(', ')}.`,
            text.answer,
            `Use ${sandboxPaths.scratch} for large temporary files, isolated source trees and build outputs outside the checkout. It is disk-backed, writable and removed when the checkout ends. /tmp is a small memory-backed filesystem.`,
            ...outside,
            isFiling(member) && text.filed,
            run.feedback,
            ending,
          ]);
          return { member, agent, ending, outside, change, prompt };
        });
      const briefs = yield* Effect.forEach(
        together.flatMap(s => ('agent' in s.does ? [{ ...s, does: s.does }] : [])),
        brief
      );
      const lead = briefs.find(b => b.member.name === step.name)!;
      const listed: (string | undefined)[] = step.each
        ? yield* findFanOutItems(step.each, graph, work).pipe(
            Effect.catchTag('EachFailed', e => Effect.fail(makeInfraError(`each failed: ${e.detail}`)))
          )
        : [undefined];
      const items = listed.length > defaultEachMax ? [listed.join('\n\n')] : listed;
      const jobs =
        briefs.length > 1 ? briefs.map(b => ({ b, item: undefined })) : items.map(item => ({ b: lead, item }));
      const caught = text.news[0]!;
      const talk = (
        { member, agent }: (typeof briefs)[number],
        prompt: string,
        fresh: string,
        cursor: NewsCursor,
        resume?: Run['sessions'][string],
        item?: string
      ) =>
        Effect.gen(function* () {
          const r = yield* runSession(
            graph,
            run.id,
            member.name,
            {
              ...makeAgentSessionSpec(graph, member.does.agent, work),
              tools: [...new Set([...agent.tools, 'workflow.ask', ...(member.back ? ['workflow.back'] : [])])],
              prompt,
              read: [sandboxPaths.input],
              ...(resume && { resume }),
            },
            {
              item,
              from: work.input,
              until: input => watch(tried, '', input),
              first: input => Effect.andThen(writeNews(run, input, ''), readInterrupt(tried, '', input, true)),
              fresh,
            }
          );
          spoke = r.id ?? spoke;
          tried = {
            ...tried,
            ...((alone || keeps) &&
              r.id !== undefined && {
                sessions: {
                  ...tried.sessions,
                  [member.name]: {
                    id: r.id,
                    home: r.home,
                    harness: agent.harness,
                    ...(agent.session === 'same' && { same: true as const }),
                    newsCursor: cursor,
                  },
                },
              }),
          };
          if (!r.cut && r.ended !== 'stop')
            return yield* new SessionStop({
              reason: r.ended === 'login' ? 'login' : 'provider',
              detail: `session ended ${r.ended} (exit ${r.exit ?? 0}), final: ${formatSqueezed(r.final, 200)}`,
            });
          return r;
        });
      const settled = yield* Effect.forEach(
        jobs,
        ({ b, item }, i) =>
          Effect.gen(function* () {
            const first = item === undefined ? b.prompt : `${b.prompt}\n\n## Item\n\n${item}`;
            const resume = keeps ? tried.sessions[step.name] : undefined;
            const turn = [
              ...(i === 0 ? [run.feedback ?? 'Continue.', caught.text, ...b.outside] : []),
              i === 0 && b.agent.session === 'same' && b.change,
              item !== undefined && `## Item\n\n${item}`,
              b.ending,
            ];
            const r = yield* talk(b, resume ? formatParagraphs(turn) : first, first, caught.cursor, resume, item);
            if (r.cut) return yield* Effect.fail(r.cut);
            return { step: b.member.name, text: r.final, refused: r.refused };
          }),
        { concurrency: briefs.length > 1 ? 'unbounded' : 1 }
      ).pipe(Effect.catchIf((e): e is Extract<typeof e, { outcome: Outcome }> => 'outcome' in e, takeCut));
      if (!Array.isArray(settled)) return settled;
      replies.push(...settled);
      const session = alone ? tried.sessions[step.name] : undefined;
      const late = session && (yield* readCallOutcome(w, tried));
      if (late && late.outcome.kind !== 'answer') return yield* takeCut(late);
      const steering = late ? late.events.filter(m => !m.input.comment) : [];
      if (steering.length) {
        const steer = `${formatCalls('', steering)}\n\nTake this into account. Your earlier tool calls are dropped, so make all of them again.`;
        yield* writeHandled(tried, steering);
        yield* store.put((tried = { ...tried, attempt: randomUUID() }));
        const r = yield* talk(lead, steer, `${lead.prompt}\n\n${steer}`, caught.cursor, session);
        if (r.cut) return yield* takeCut(r.cut);
        replies.splice(0, replies.length, { step: step.name, text: r.final, refused: r.refused });
      }
    }

    const reported = Object.fromEntries(
      together.map(({ name }) => [
        name,
        formatParagraphs(replies.flatMap(r => (r.step === name ? [r.text.trim()] : []))),
      ])
    );
    tried = { ...tried, reported: { ...tried.reported, ...reported } };
    tree = yield* sandbox.readSnapshot({ work });
    const diff = yield* readCheckoutDiff(work);
    const published = yield* sandbox.readSnapshot({ work, at: work.published ?? work.head ?? work.base });
    const { drafts, verdict, plan } = yield* runDraftHooks(graph, tried, {
      ensure: true,
      tools,
      ...(replying && { replying }),
      ...(held && { held }),
      ...(pulled && { pulled }),
      ...(tree === before && { untouched: true }),
      ...(diff.trim() && { changed: true }),
      ...(tree !== published && { dirty: true }),
      base,
      ...(t.pull && { to: t.pull.number }),
    });
    const drafted = drafts.map(d => d.draft).filter(Schema.is(EngineProposal));
    const picked = pickTryOutcome({
      step,
      run,
      proposals: drafted,
      problems: replies.flatMap(r => r.refused ?? []),
      diff,
      verdict,
      plan,
    });
    const blocked = isQuiet(w) && drafted.find(p => p.kind === 'ask' && 'runner' in p);
    if (blocked && 'runner' in blocked)
      return { failure: makeInfraError(`the agent is blocked: ${blocked.runner}`), run: tried, tree };
    if ('outcome' in picked) return done(picked.outcome, tried);
    const { world, back, problems, answered } = picked;
    if (tried.attempt) {
      const path = getFrozenPath(store.getRunDir(run.id), tried.attempt);
      yield* Effect.try({
        try: () => writeFileAtomic(path, { drafts, world }, { mode: 0o600 }),
        catch: cause => new StoreError({ path, cause }),
      });
    }
    const checked = answered
      ? { outcome: { kind: 'pass' } as const }
      : yield* Effect.raceFirst(
          runStepChecks(
            step,
            {
              run: run.id,
              ...work,
              subject: run.subject,
              context: text.context,
              reply: replies.map(r => r.text).join('\n\n'),
              drafts,
              ...(run.answers && { answers: run.answers }),
              ...(run.judges && { judges: run.judges }),
            },
            graph
          ),
          Effect.map(watch(tried, text.news[1]!.text, work.input), cut => ({ cut }))
        );
    if (!answered && step.checks.length > 0) tree = yield* sandbox.readSnapshot({ work });
    if ('cut' in checked) return yield* takeCut(checked.cut);
    const { outcome: gated } = checked;
    if ('judges' in checked && checked.judges) tried = { ...tried, judges: { ...tried.judges, ...checked.judges } };
    if (gated.kind === 'failed' || (gated.kind === 'pass' && problems.length > 0))
      return done(
        gated.kind === 'failed'
          ? { ...gated, problems: [...gated.problems, ...problems] }
          : { kind: 'failed', checks: [], proposals: [], problems },
        tried
      );
    if (gated.kind !== 'pass') return done(gated, tried);
    if (back) return done({ kind: 'back', why: back.why }, tried);

    yield* sandbox.saveWorkspace({ run: run.id, work, tree });
    const pin = {
      ...(answered && { answered: true as const }),
      tree,
      ...(work.head && { head: work.head }),
      base: work.base,
    };
    yield* store.put((tried = { ...tried, passed: pin }));
    return { ...(yield* land(world, tried, tree)), saved: true as const };
  });
