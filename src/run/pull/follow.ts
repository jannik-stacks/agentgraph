import { Effect, Option, Stream } from 'effect';
import { Sandbox } from '../../sandbox.ts';
import { readGit, gitIdentity, writeCheckoutTree, hostGit, mergeTreeOnto } from '../../git.ts';
import {
  type Workflow,
  isRunDone,
  isHumanWaitStep,
  formatFailedTryFeedback,
  removeThreads,
  formatParagraphs,
} from '../../workflow.ts';
import type { Graph } from '../../folder.ts';
import { Store } from '../../store.ts';
import { findSubjects, readSubject, writeSubject } from '../../subjects.ts';
import { findBranchPull, type Issue, type Applied, readIssueNumber } from '../../event.ts';
import type { Proposal } from '../../proposal.ts';
import { context, getEvents, formatSqueezed } from '../../context.ts';
import { readIssueWithPull, writeReceivedEvents } from '../events.ts';
import { writeAppliedTrace, writeStatus, useRunLink } from '../settle.ts';
import { startProposedRun } from '../start.ts';
import { runSetup } from '../checkout.ts';
import { runStepChecks } from '../check.ts';
import type { Checkout, Run } from '../../types.ts';
import { formatRunBranch } from './branch.ts';

const writeSavedWork = (git: Checkout['git'], tree: string, parent: string) =>
  readGit(git, [...gitIdentity, 'commit-tree', tree, '-p', parent, '-m', 'Saved work']);

export const moveCheckoutOnto = (work: Checkout, onto: string, first: boolean) =>
  Effect.gen(function* () {
    const tip = work.head ?? work.base;
    if (first && (yield* readGit(work.git, ['merge-base', onto, tip])) !== onto) {
      const head = yield* writeSavedWork(work.git, yield* writeCheckoutTree(work), tip);
      yield* hostGit(work.git, ['read-tree', '-u', '--reset', (yield* mergeTreeOnto(work, onto, head)).tree]);
    }
    work.base = onto;
    return work;
  });

export const moveSavedWork = (made: Checkout, own: string, run: Run) =>
  Effect.gen(function* () {
    if (!made.saved) return run;
    const message = yield* readGit(made.git, ['log', '-1', '--format=%B', made.saved]);
    const from =
      /^baseline ([0-9a-f]{40,64})$/m.exec(message)?.[1] ?? (yield* readGit(made.git, ['rev-parse', `${made.saved}^`]));
    const onto = made.head ?? made.base;
    const tree = yield* writeCheckoutTree(made);
    if (from === onto || tree === (yield* readGit(made.git, ['rev-parse', `${onto}^{tree}`]))) return run;
    const head = yield* writeSavedWork(made.git, tree, from);
    const n = readIssueNumber(run.subject);
    const applied = yield* writeSubject(n, { kind: 'rebase', branch: own, from, onto, head }, made);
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
          sha: yield* sandbox.readHead(on.pull.base),
          pull: findBranchPull(issues, on.pull.base)?.number,
        }
      : { branch: stacked.branch, sha: on.pull.head, pull: stacked.pull };
    const named = formatRunBranch(w, given, issues);
    const tipSha =
      (named && (yield* sandbox.readHead(named).pipe(Effect.orElseSucceed(() => undefined)))) ??
      findBranchPull(issues, named)?.pull.head ??
      '';
    if (!(yield* Effect.isSuccess(store.lock(given.id)))) return;
    const run = (yield* store.get(given.id)) ?? given;
    const base = run.stackBase;
    if (isRunDone(run) || !base) return;
    const landed = to.branch !== base.branch;
    const stuck = `#${base.pull} moved and`;
    const unprompted = base.from !== undefined && run.status === 'waiting' && !run.reason?.includes(stuck);
    if (!landed && !unprompted && base.sha === to.sha && (base.tip ?? '') === tipSha) return;
    const branch = formatRunBranch(w, run, [yield* readSubject(run.subject)])!;
    const work = yield* sandbox.checkout(to.branch, branch);
    if ((work.head ?? '') !== tipSha) return;
    const last = base.from ?? base.sha;
    const fork = (a: string, b: string) => readGit(work.git, ['merge-base', a, b]);
    const common = work.head && (yield* fork(work.head, to.sha));
    const from =
      work.head &&
      common &&
      (yield* Effect.orElseSucceed(fork(last, work.head), () => '')) === last &&
      (yield* fork(common, last)) === common
        ? last
        : common;
    const clean =
      from && from !== to.sha && !(landed && (yield* mergeTreeOnto(work, to.sha, work.head!, from)).files.length > 0);
    const pull = landed ? (yield* findSubjects({ branch })).find(p => p.state === 'open') : undefined;
    const rebase = clean ? [{ kind: 'rebase' as const, branch, from, onto: to.sha }] : [];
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
    yield* store.put(
      yield* writeStatus(
        w,
        {
          ...kept,
          ...(text && { reason: text }),
          ...(next && { stackBase: next }),
          ...(landed && run.checkout && { checkout: { ...run.checkout, base: to.branch } }),
        },
        graph
      )
    );
  }).pipe(Effect.scoped);

export const readBaseGain = (git: Checkout['git'], base: string, from: string, onto: string) =>
  Effect.gen(function* () {
    const log = yield* readGit(git, ['log', '--no-decorate', '--format=%h %s%n%b', `${from}..${onto}`]);
    const diff = yield* readGit(git, ['diff', '--no-color', '--no-ext-diff', '--text', from, onto]);
    const read = (numbers: number[]) =>
      Effect.map(
        Effect.forEach([...new Set(numbers)].slice(0, 10), n => Effect.option(readSubject(n))),
        found => found.flatMap(o => (Option.isSome(o) ? [o.value] : []))
      );
    const named = yield* read([...log.matchAll(/(?<![\w/])#(\d+)\b/g)].map(m => Number(m[1])));
    const closed = yield* read(
      named
        .flatMap(t => (t.pull ? [...t.body.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)/gi)] : []))
        .map(m => Number(m[1]))
        .filter(n => !named.some(t => t.number === n))
    );
    return [
      '## What the base gained',
      `${base} moved from ${from.slice(0, 7)} to ${onto.slice(0, 7)} since this change was written. Read why before you judge or change anything that touches it.`,
      ...[...named, ...closed].map(
        t => `### #${t.number} ${t.title} (${t.pull ? 'pull request' : 'issue'})\n\n${formatSqueezed(t.body, 4000)}`
      ),
      `### Commits\n\n${formatSqueezed(log, 8000)}`,
      `### Diff\n\n\`\`\`diff\n${formatSqueezed(diff, 60_000)}\n\`\`\``,
    ].join('\n\n');
  });

export const runCatchUp = (w: Workflow, run: Run, graph: Graph, pull: NonNullable<Issue['pull']>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const at = w.steps.find(s => s.name === run.step)!;
    const waits = run.status === 'waiting' && isHumanWaitStep(at);
    const checked = waits || run.status === 'done';
    const step = waits ? at : w.steps.findLast(isHumanWaitStep)!;
    const to = w.steps.find(s => s.name === step.back?.to);
    const { ready: _, ...made } = yield* Effect.flatMap(Sandbox, s =>
      s.checkout(pull.base, undefined, undefined, graph)
    );
    const work = { ...made, head: pull.head };
    const onto = work.base;
    const from = yield* readGit(work.git, ['merge-base', pull.head, onto]);
    const behind = step.follow !== 'none' && !run.stackBase && from !== onto;
    const pending = checked && run.moved?.onto === onto ? run.moved : undefined;
    const renewed = waits && (run.blocked !== undefined || (run.graph ?? graph.sha) !== graph.sha);
    const { blocked: _blocked, moved: _moved, ...current } = { ...removeThreads(run), graph: graph.sha };
    const reopened = waits ? current : { ...current, step: step.name, status: 'waiting' as const };
    if (!behind && !renewed && !pending)
      return run.graph ? undefined : { run: { ...current, ...(run.moved && { moved: run.moved }) } };
    let same = false;
    let since = pending?.from;
    if (behind) {
      const merge = step.follow !== 'rebase';
      const branch = pull.branch;
      const verb = merge ? 'merges with' : 'rebases onto';
      const proposal: Proposal = merge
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
      const { tree, files } = yield* mergeTreeOnto(work, onto, pull.head);
      if (merge && files.length === 0) yield* hostGit(work.git, ['read-tree', '-u', '--reset', tree]);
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
          yield* readBaseGain(work.git, pull.base, run.moved?.from ?? from, onto),
        ].join('\n\n');
        const seed = { onto: { sha: onto, ...(merge && { merge: true as const }) }, feedback: why };
        if (!resolver) return { run: { ...reopened, onto: seed.onto }, outcome: { kind: 'back', why } as const };
        const proposed = { kind: 'run', workflow: resolver.name, issue: readIssueNumber(run.subject) } as const;
        if (yield* startProposedRun(graph, run, proposed, { ...seed, ...(run.checkout && { checkout: run.checkout }) }))
          return { run: current };
      }
      if (!applied.ok) {
        const body = `${branch} no longer ${verb} ${pull.base}: ${applied.reason}. Update it by hand.`;
        const reason = waits ? body : formatParagraphs([current.reason, body]);
        return { run: yield* writeStatus(w, { ...current, reason }, graph) };
      }
      since = run.moved?.from ?? from;
      const head = work.published && (yield* readGit(work.git, ['log', '-1', '--format=%b', work.published]));
      yield* store.put({ ...run, moved: { from: since, onto, ...(head && { head }) } });
      const patch = (diff: Buffer) =>
        Effect.map(
          hostGit(work.git, ['patch-id', '--stable'], { input: diff.toString('utf8') }),
          out => out.toString('utf8').split(' ')[0]
        );
      const before = yield* patch(yield* hostGit(work.git, ['diff', from, pull.head]));
      const after = yield* patch(yield* hostGit(work.git, ['diff', onto, yield* writeCheckoutTree(work)]));
      same = before === after;
    } else yield* hostGit(work.git, ['read-tree', '-u', '--reset', pull.head]);
    if (!checked) return { run: { ...current, ...(since !== undefined && { moved: { from: since, onto } }) } };
    if (!to) return { run: current };
    yield* runSetup(graph, work, run);
    const t = yield* readIssueWithPull(w, run, graph);
    yield* writeReceivedEvents(run, getEvents(t));
    const moved =
      since === undefined ? undefined : { from: since, text: yield* readBaseGain(work.git, pull.base, since, onto) };
    const left = {
      run: run.id,
      ...work,
      subject: run.subject,
      context: context(t),
      reply: '',
      proposals: [],
      answers: run.answers,
      ...(moved && { moved }),
      ...(run.judges && { judges: run.judges }),
    };
    const own = same && !renewed;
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
    return outcome.kind === 'failed'
      ? {
          run: kept(reopened),
          outcome: {
            kind: 'back',
            why: formatParagraphs([formatFailedTryFeedback(outcome), moved?.text]),
          } as const,
        }
      : outcome.kind === 'pass'
        ? { run: kept(current) }
        : { run: kept(current), outcome };
  }).pipe(Effect.scoped);
