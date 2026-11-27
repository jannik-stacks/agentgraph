import { Effect } from 'effect';
import type { Issue } from '../../event.ts';
import type { Graph } from '../../folder.ts';
import { Store } from '../../store.ts';
import { Tracker, findBranchPull } from '../../tracker.ts';
import { type Workflow, formatTemplate } from '../../workflow.ts';
import type { Run } from '../../types.ts';

export const formatRunBranch = (
  w: Pick<Workflow, 'branch'> | undefined,
  run: Pick<Run, 'issue' | 'checkout'>,
  issues: Issue[] = []
) =>
  run.checkout?.branch ??
  (w?.branch === undefined
    ? undefined
    : formatTemplate(w.branch, issues.find(t => t.number === run.issue) ?? { number: run.issue }));

export const findRunPull = (
  w: Pick<Workflow, 'branch'> | undefined,
  run: Pick<Run, 'issue' | 'checkout'>,
  issues: Issue[]
) => findBranchPull(issues, formatRunBranch(w, run, issues));

export const readNewestBranch = <B extends string | undefined>(
  issue: number,
  keep: (r: Run) => boolean,
  named: (r?: Run) => B
) =>
  Effect.gen(function* () {
    const run = (yield* (yield* Store).list({ issue }))
      .filter(keep)
      .toSorted((a, b) => a.started.localeCompare(b.started))
      .at(-1);
    const branch = named(run);
    return { run, branch, pulls: branch === undefined ? [] : yield* (yield* Tracker).issues({ branch }) };
  });

export const readEarlierBranch = (w: Workflow, run: Run, named: string) =>
  Effect.map(
    readNewestBranch(
      run.issue,
      r => r.workflow === w.name && r.id !== run.id && r.started < run.started && !!r.checkout?.branch,
      before => before?.checkout?.branch ?? named
    ),
    ({ run: before, branch, pulls }) => ({ before, branch, pull: findBranchPull(pulls, branch) })
  );

export const readWorkedPull = (graph: Graph, issue: Issue) => {
  const named = (r?: Run) => r && formatRunBranch(graph.workflows[r.workflow], r, [issue]);
  return Effect.map(
    readNewestBranch(issue.number, r => named(r) !== undefined, named),
    ({ branch, pulls }) => findBranchPull(pulls, branch)?.number
  );
};

export const findStackBase = (w: Workflow, stacksOn: number, open: Issue[]): Run['stackBase'] => {
  const on = open.find(t => t.number === stacksOn);
  const pull = on?.pull ? on : findRunPull(w, { issue: stacksOn }, open);
  return pull?.pull && { pull: pull.number, branch: pull.pull.branch, sha: pull.pull.head };
};

export const findHold = (graph: Graph, r: Run, open: Issue[]) =>
  Effect.gen(function* () {
    const w = graph.workflows[r.workflow]!;
    const t = open.find(t => t.number === r.issue);
    if (w.branch === undefined || !t) return undefined;
    const closes = (t.dependsOn ?? []).filter(n => open.some(o => o.number === n)).map(n => `#${n}`);
    const on = graph.stacks && !r.checkout ? t.stacksOn : undefined;
    const parent = open.find(o => o.number === on);
    const waits = parent && !parent.pull && !findRunPull(w, { issue: on! }, open);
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
    const parent = yield* (yield* Tracker).issue(n);
    if (parent.pull) return parent.state === 'merged';
    const { branch, pulls } = yield* readNewestBranch(
      n,
      r => !!r.checkout?.branch,
      r => formatRunBranch(w, r ?? { issue: n }, [parent])
    );
    return branch === undefined || pulls.some(p => p.state === 'merged');
  }).pipe(Effect.catch(e => Effect.as(Effect.logWarning(`stack parent #${n}`, e), true)));
