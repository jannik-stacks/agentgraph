import { Effect, Result, Stream } from 'effect';
import { Sandbox } from '../../sandbox.ts';
import { readGit } from '../../git.ts';
import {
  formatRunBranch,
  type Workflow,
  isRunDone,
  isHumanWaitStep,
  formatFailedTryFeedback,
  removeReplyTargets,
  formatParagraphs,
} from '../../workflow.ts';
import type { Graph } from '../../folder.ts';
import { Store } from '../../store.ts';
import { findSubjects, getEvents, readContext, readNeededSubjects, readSubject, writeSubject } from '../../subjects.ts';
import { type Applied, readIssueNumber, type Subject } from '../../event.ts';
import { findBranchPull, type Issue } from '../../plugins/events.ts';
import type { Push, Rebase } from '../../proposal.ts';
import { readIssueWithPull, writeReceivedEvents } from '../events.ts';
import { writeAppliedTrace, writeRun, runAdmission, useRunLink } from '../settle.ts';
import { startWorkflowRun } from '../start.ts';
import { runSetup } from '../checkout.ts';
import { runStepChecks } from '../check.ts';
import { makeOutcomeLine } from '../../trace.ts';
import { formatFailure } from '../execute.ts';
import type { Run } from '../../record.ts';
import type { Checkout } from '../../types.ts';

export const moveSavedWork = (made: Checkout, own: string, run: Run) =>
  Effect.gen(function* () {
    const saved = yield* (yield* Sandbox).readSavedWork({ work: made });
    if (!saved) return run;
    const n = readIssueNumber(run.subject);
    const applied = yield* writeSubject(
      n,
      { kind: 'rebase', branch: own, from: saved.from, onto: made.head ?? made.base, head: saved.head },
      made
    );
    yield* (yield* Store).trace(run.id, { at: new Date().toISOString(), step: run.step, applied });
    if (applied.ok) return run;
    return {
      ...run,
      feedback: formatParagraphs([
        run.feedback,
        `${own} moved: ${applied.reason}.`,
        'Resolve each conflict so both sides keep working, remove every marker, and push.',
      ]),
    };
  });

export const runFollow = (w: Workflow, given: Run, issues: Issue[], graph: Graph) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const sandbox = yield* Sandbox;
    const stacked = given.stackBase;
    if (!stacked) return;
    const on = issues.find(t => t.number === stacked.pull) ?? (yield* readSubject(stacked.pull));
    const merged = on.state === 'merged';
    if (!on.pull || (on.state !== 'open' && !merged)) return;
    const to = merged
      ? {
          branch: on.pull.base,
          sha: yield* sandbox.readHead({ ref: on.pull.base }),
          pull: findBranchPull(issues, on.pull.base)?.number,
        }
      : { branch: stacked.branch, sha: on.pull.head, pull: stacked.pull };
    const named = formatRunBranch(w, given, issues);
    const tipSha =
      (named && (yield* sandbox.readHead({ ref: named }).pipe(Effect.orElseSucceed(() => undefined)))) ??
      findBranchPull(issues, named)?.pull.head ??
      '';
    if (!(yield* Effect.isSuccess(store.lock(given.id)))) return;
    let run = (yield* store.get(given.id)) ?? given;
    const base = run.stackBase;
    if (isRunDone(run) || !base) return;
    const landed = to.branch !== base.branch;
    const stuck = `#${base.pull} moved and`;
    const unprompted = base.from !== undefined && run.status === 'waiting' && !run.reason?.includes(stuck);
    if (!landed && !unprompted && base.sha === to.sha && (base.tip ?? '') === tipSha) return;
    const branch = formatRunBranch(w, run, [yield* readSubject(run.subject)])!;
    const admitted = yield* runAdmission(graph, run);
    run = admitted.run;
    if (admitted.why !== undefined) return;
    const work = yield* sandbox.checkout({ from: to.branch, branch });
    if ((work.head ?? '') !== tipSha) return;
    const moved = work.head
      ? yield* sandbox.moveWorkspace({ work, onto: to.sha, head: work.head, since: base.from ?? base.sha })
      : undefined;
    const from = moved?.from;
    const clean = moved !== undefined && moved.from !== to.sha && !(landed && moved.files.length > 0);
    const pull = landed ? (yield* findSubjects({ branch })).find(p => p.state === 'open') : undefined;
    const rebase = clean ? [{ kind: 'rebase' as const, branch, from: moved.from, onto: to.sha }] : [];
    const retarget = (pull ? [pull] : []).map(p => ({
      kind: 'pull_request' as const,
      branch,
      base: to.branch,
      title: p.title,
      body: p.body.replace(/^Stacks on #\d+\.?\s*/gim, to.pull === undefined ? '' : `Stacks on #${to.pull}\n\n`),
    }));
    const done = yield* Effect.forEach([...rebase, ...retarget], p =>
      writeSubject(readIssueNumber(run.subject), p, work)
    ).pipe(useRunLink(run));
    yield* writeAppliedTrace(run.id, run.step, done);
    if (landed && done.some(a => !a.ok)) return;
    const failed = done.find(a => !a.ok && a.proposal.kind === 'rebase');
    const refused = failed?.moved
      ? (yield* Stream.runCollect(store.read(run.id))).filter(
          t =>
            'applied' in t &&
            t.applied.moved &&
            t.applied.proposal.kind === 'rebase' &&
            t.applied.proposal.onto === to.sha
        ).length
      : 0;
    const { from: _pending, tip: _tip, ...rest } = base;
    const { reason, stackBase: _stackBase, ...kept } = run;
    const question = reason?.split(stuck)[0]!.trimEnd();
    const body =
      failed &&
      !landed &&
      run.status === 'waiting' &&
      `${stuck} ${branch} could not follow: ${failed.reason}. Rebase it by hand, or say what to do.`;
    const text = formatParagraphs([question, body]);
    const next = landed
      ? to.pull !== undefined && { pull: to.pull, branch: to.branch, sha: to.sha }
      : {
          ...rest,
          sha: to.sha,
          ...(failed && from
            ? { from, ...((!failed.moved || refused >= 3) && { tip: tipSha }) }
            : !clean && tipSha && { tip: tipSha }),
        };
    yield* writeRun(graph, {
      ...kept,
      ...(text && { reason: text }),
      ...(next && { stackBase: next }),
      ...(landed && run.checkout && { checkout: { ...run.checkout, base: to.branch } }),
    });
  }).pipe(Effect.scoped);

export const readBaseGain = (subject: Subject, work: Checkout, base: string, from: string, onto: string) =>
  Effect.gen(function* () {
    const sandbox = yield* Sandbox;
    const log = yield* sandbox.readLog({ work, from, to: onto });
    const diff = yield* sandbox.readDiff({ work, from, to: onto });
    return (yield* readNeededSubjects(read => readContext(subject, { gain: { base, from, onto, log, diff, ...read } })))
      .gain!;
  });

const follow = (w: Workflow, given: Run, graph: Graph, pull: NonNullable<Issue['pull']>) =>
  Effect.gen(function* () {
    const { run, why } = yield* runAdmission(graph, given);
    if (why !== undefined) return;
    const store = yield* Store;
    const sandbox = yield* Sandbox;
    const at = w.steps.find(s => s.name === run.step)!;
    const waits = run.status === 'waiting' && isHumanWaitStep(at);
    const checked = waits || run.status === 'done';
    const step = waits ? at : w.steps.findLast(isHumanWaitStep)!;
    const to = w.steps.find(s => s.name === step.back?.to);
    const { ready: _, ...made } = yield* sandbox.checkout({ from: pull.base }, graph);
    const work = { ...made, head: pull.head };
    const onto = work.base;
    const follows = step.follow !== 'none' && !run.stackBase;
    const { from, files, same } = yield* sandbox.moveWorkspace({
      work,
      onto: follows ? onto : pull.head,
      head: pull.head,
    });
    const behind = follows && from !== onto;
    const pending = checked && run.moved?.onto === onto ? run.moved : undefined;
    const renewed = waits && (run.blocked !== undefined || (run.graph ?? graph.sha) !== graph.sha);
    const { blocked: _blocked, moved: _moved, ...current } = { ...removeReplyTargets(run), graph: graph.sha };
    const reopened = waits ? current : { ...current, step: step.name, status: 'waiting' as const };
    if (!behind && !renewed && !pending)
      return run.graph ? undefined : { run: { ...current, ...(run.moved && { moved: run.moved }) } };
    let since = pending?.from;
    if (behind) {
      const merge = step.follow !== 'rebase';
      const branch = pull.branch;
      const verb = merge ? 'merges with' : 'rebases onto';
      const proposal: typeof Push.Type | typeof Rebase.Type = merge
        ? { kind: 'push', branch, message: `Merge ${pull.base} into ${branch}`, onto, merge: true }
        : { kind: 'rebase', branch, from, onto };
      const tried = (yield* Stream.runCollect(store.read(run.id))).filter(
        t => 'applied' in t && !t.applied.ok && 'onto' in t.applied.proposal && t.applied.proposal.onto === onto
      ).length;
      const conflict =
        step.conflict ?? Object.values(graph.workflows).find(w => w.on.conflict)?.name ?? (to ? 'back' : 'ask');
      const resolver = conflict === 'back' || conflict === 'ask' ? undefined : graph.workflows[conflict];
      const handled = conflict === 'back' || resolver !== undefined;
      if (tried >= (handled ? 2 : 1)) return { run: current };
      const applied: Applied =
        files.length > 0
          ? { proposal, ok: false, reason: `conflicts in ${files.join(', ')}` }
          : yield* writeSubject(readIssueNumber(run.subject), proposal, work);
      yield* store.trace(run.id, { at: new Date().toISOString(), step: run.step, applied });
      if (!applied.ok && tried === 0 && handled) {
        const why = [
          [
            `${branch} no longer ${verb} ${pull.base} at ${onto.slice(0, 7)}: ${applied.reason}.`,
            `The work tree now starts on ${pull.base} with this change applied and conflict markers left where they clash.`,
            'Resolve each conflict so both sides keep working, remove every marker, and push.',
          ].join(' '),
          yield* readBaseGain(run.subject, work, pull.base, run.moved?.from ?? from, onto),
        ].join('\n\n');
        const seed = { onto: { sha: onto, ...(merge && { merge: true as const }) }, feedback: why };
        if (!resolver) return { run: { ...reopened, onto: seed.onto }, outcome: { kind: 'back', why } as const };
        const resolved = { ...seed, parent: run.id, ...(run.checkout && { checkout: run.checkout }) };
        if (yield* startWorkflowRun(graph, { workflow: resolver.name, issue: readIssueNumber(run.subject) }, resolved))
          return { run: current };
      }
      if (!applied.ok) {
        const body = `${branch} no longer ${verb} ${pull.base}: ${applied.reason}. Update it by hand.`;
        const reason = waits ? body : formatParagraphs([current.reason, body]);
        return { run: { ...current, reason } };
      }
      since = run.moved?.from ?? from;
      const head = work.published && (yield* readGit(work.git, ['log', '-1', '--format=%b', work.published]));
      yield* store.put({ ...run, moved: { from: since, onto, ...(head && { head }) } });
    } else yield* sandbox.restoreWorkspace({ work, to: pull.head });
    if (!checked) return { run: { ...current, ...(since !== undefined && { moved: { from: since, onto } }) } };
    if (!to) return { run: current };
    yield* runSetup(graph, work, run);
    const t = yield* readIssueWithPull(graph, run);
    yield* writeReceivedEvents(run, getEvents(t));
    const moved =
      since === undefined
        ? undefined
        : { from: since, text: yield* readBaseGain(run.subject, work, pull.base, since, onto) };
    const left = {
      run: run.id,
      ...work,
      subject: run.subject,
      context: (yield* readContext(run.subject, { read: t })).context,
      reply: '',
      proposals: [],
      answers: run.answers,
      ...(moved && { moved }),
      ...(run.judges && { judges: run.judges }),
    };
    const own = behind && same && !renewed;
    const judged = (name: string) => graph.checks[name]?.agent !== undefined;
    const scripts = step.checks.filter(c => !judged(c));
    const later = own ? step.checks.filter(judged) : [];
    let { outcome, judges } = yield* runStepChecks(own ? { ...step, checks: scripts } : to, left, graph);
    if (outcome.kind === 'pass' && later.length > 0) {
      const reply = formatParagraphs([
        `The base ${pull.base} moved from ${from.slice(0, 7)} to ${onto.slice(0, 7)}; the change stays the same.`,
        scripts.length > 0 && `These checks passed on the updated branch: ${scripts.join(', ')}.`,
      ]);
      const second = yield* runStepChecks({ ...step, checks: later }, { ...left, reply }, graph);
      outcome = second.outcome;
      judges = { ...judges, ...second.judges };
    }
    const kept = (r: Run) => (judges ? { ...r, judges: { ...r.judges, ...judges } } : r);
    if (outcome.kind !== 'failed')
      return { run: kept(current), outcome: outcome.kind === 'pass' ? undefined : outcome };
    const whyBack = formatParagraphs([formatFailedTryFeedback(outcome), moved?.text]);
    return { run: kept(reopened), outcome: { kind: 'back', why: whyBack } as const };
  }).pipe(Effect.scoped);

export const runCatchUp = (w: Workflow, r: Run, graph: Graph, pull: NonNullable<Issue['pull']>) =>
  Effect.gen(function* () {
    if (r.status === 'waiting' && !w.steps.some(s => s.name === r.step))
      return yield* Effect.logWarning(`catch up run ${r.id}: step ${r.step} is no longer in ${w.name}`);
    const store = yield* Store;
    const sandbox = yield* Sandbox;
    const base = yield* sandbox.readHead({ ref: pull.base });
    const head = yield* sandbox.readHead({ ref: pull.branch }).pipe(Effect.orElseSucceed(() => pull.head));
    const same = r.blocked?.base === base && r.blocked.head === head && r.blocked.graph === graph.sha;
    if (same && !r.blocked?.retry) return;
    const { blocked: _, ...ready } = r;
    if (r.blocked) yield* store.put(ready);
    const caught = yield* Effect.result(follow(w, r, graph, pull));
    if (Result.isSuccess(caught)) return caught.success;
    if (caught.failure._tag === 'StoreError') return yield* caught.failure;
    const question = `Catch-up failed: ${formatFailure(caught.failure)}`;
    yield* store.trace(r.id, makeOutcomeLine(r.step, { kind: 'ask', question }, r));
    const moved = (yield* store.get(r.id))?.moved;
    const own = moved?.onto !== r.moved?.onto ? moved?.head : undefined;
    const blocked = { base, head: own ?? head, graph: graph.sha, ...(!same && { retry: true as const }) };
    return { run: { ...ready, ...(moved && { moved }), blocked }, outcome: undefined };
  }).pipe(Effect.catchTag('SandboxError', e => Effect.logError(`catch up run ${r.id}`, e)));
