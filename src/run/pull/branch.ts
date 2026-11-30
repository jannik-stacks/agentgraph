import { Effect } from 'effect';
import type { Rpc } from 'effect/rpc';
import { findBranchPull, type Issue, isRunOn, readIssueNumber } from '../../event.ts';
import type { Graph } from '../../folder.ts';
import { Store } from '../../store.ts';
import { findSubjects, makePulls, ReadBranches, readSubject, Subjects } from '../../subjects.ts';
import { type Workflow, formatTemplate } from '../../workflow.ts';
import type { Run } from '../../types.ts';

export const readRunBranches = (graph: Graph, runs: readonly Run[], issues: readonly Issue[], search = false) =>
  Effect.flatMap(Subjects, s =>
    !s.handles(ReadBranches)
      ? Effect.succeed<Rpc.Success<typeof ReadBranches>>({})
      : s.send(ReadBranches, {
          runs: runs.map(r => ({
            id: r.id,
            issue: readIssueNumber(r.subject),
            parent: issues.find(t => isRunOn(r, t.number))?.parent,
            branch: r.checkout?.branch,
            template: graph.workflows[r.workflow]?.branch,
          })),
          ...(!search && { pulls: makePulls(issues) }),
        })
  );

const readNewestBranch = <B extends string | undefined>(
  issue: number,
  keep: (r: Run) => boolean,
  named: (r?: Run) => B
) =>
  Effect.gen(function* () {
    const run = (yield* (yield* Store).list())
      .filter(r => isRunOn(r, issue) && keep(r))
      .toSorted((a, b) => a.started.localeCompare(b.started))
      .at(-1);
    const branch = named(run);
    return { run, branch, pulls: branch === undefined ? [] : yield* findSubjects({ branch }) };
  });

export const readEarlierBranch = (w: Workflow, run: Run, named: string) =>
  Effect.map(
    readNewestBranch(
      readIssueNumber(run.subject),
      r => r.workflow === w.name && r.id !== run.id && r.started < run.started && !!r.checkout?.branch,
      before => before?.checkout?.branch ?? named
    ),
    ({ run: before, branch, pulls }) => ({ before, branch, pull: findBranchPull(pulls, branch) })
  );

export const readWorkedPull = (graph: Graph, issue: Issue) =>
  Effect.gen(function* () {
    const named = (r: Run) => (r.checkout?.branch ?? graph.workflows[r.workflow]?.branch) !== undefined;
    const { run } = yield* readNewestBranch(issue.number, named, () => undefined);
    return run && (yield* readRunBranches(graph, [run], [issue], true))[run.id]?.pulls[0]?.number;
  });

export const findStackBase = (w: Workflow, stacksOn: number, open: Issue[]): Run['stackBase'] => {
  const on = open.find(t => t.number === stacksOn);
  const pull = on?.pull ? on : findBranchPull(open, w.branch && formatTemplate(w.branch, on ?? { number: stacksOn }));
  return pull?.pull && { pull: pull.number, branch: pull.pull.branch, sha: pull.pull.head };
};

export const findHold = (graph: Graph, r: Run, open: Issue[]) =>
  Effect.gen(function* () {
    const w = graph.workflows[r.workflow]!;
    const t = open.find(t => isRunOn(r, t.number));
    if (w.branch === undefined || !t) return undefined;
    const closes = (t.dependsOn ?? []).filter(n => open.some(o => o.number === n)).map(n => `#${n}`);
    const on = graph.stacks && !r.checkout ? t.stacksOn : undefined;
    const parent = open.find(o => o.number === on);
    const waits = parent && !findStackBase(w, on!, open);
    const dropped = on !== undefined && !parent && !(yield* isWorkLanded(w, on));
    const until = [
      closes.length && `${closes.join(', ')} ${closes.length > 1 ? 'close' : 'closes'}`,
      waits && `#${on} has a pull request`,
    ].filter(Boolean);
    const why = [
      until.length && `until ${until.join(' and ')}`,
      dropped && `#${on}, which it stacks on, closed without a merged pull request`,
    ].filter(Boolean);
    return why.length ? why.join('; ') : undefined;
  });

const isWorkLanded = (w: Workflow, n: number) =>
  Effect.gen(function* () {
    const parent = yield* readSubject(n);
    if (parent.pull) return parent.state === 'merged';
    const { branch, pulls } = yield* readNewestBranch(
      n,
      r => !!r.checkout?.branch,
      r => r?.checkout?.branch ?? (w.branch && formatTemplate(w.branch, parent))
    );
    return branch === undefined || pulls.some(p => p.state === 'merged');
  }).pipe(Effect.catch(e => Effect.as(Effect.logWarning(`stack parent #${n}`, e), true)));
