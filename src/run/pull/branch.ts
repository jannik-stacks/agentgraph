import { Effect, Record, Struct } from 'effect';
import type { Rpc } from 'effect/rpc';
import { findBranchPull, type Issue, isRunOn, readIssueNumber } from '../../event.ts';
import type { Graph } from '../../folder.ts';
import { Store } from '../../store.ts';
import { findSubjects, ReadBranches, readSubject, Subjects } from '../../subjects.ts';
import { type Workflow, formatTemplate } from '../../workflow.ts';
import type { Run } from '../../types.ts';

export const readRunBranches = (graph: Pick<Graph, 'workflows'>, runs: readonly Run[], subjects?: readonly Issue[]) =>
  runs.length === 0 || subjects?.length === 0
    ? Effect.succeed<Rpc.Success<typeof ReadBranches>>({})
    : Effect.flatMap(Subjects, s =>
        s.send(ReadBranches, {
          runs: runs.map(r => Struct.pick(r, ['id', 'subject', 'workflow', 'checkout'])),
          templates: Record.map(graph.workflows, w => w.branch),
          ...(subjects && { subjects }),
        })
      );

const readNewestRun = (issue: number, keep: (r: Run) => boolean) =>
  Effect.map(
    Effect.flatMap(Store, s => s.list()),
    runs =>
      runs
        .filter(r => isRunOn(r, issue) && keep(r))
        .toSorted((a, b) => a.started.localeCompare(b.started))
        .at(-1)
  );

const readNewestBranch = <B extends string | undefined>(
  issue: number,
  keep: (r: Run) => boolean,
  named: (r?: Run) => B
) =>
  Effect.gen(function* () {
    const run = yield* readNewestRun(issue, keep);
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

export const readWorkedPull = (graph: Graph, n: number) =>
  Effect.gen(function* () {
    const run = yield* readNewestRun(n, r => (r.checkout?.branch ?? graph.workflows[r.workflow]?.branch) !== undefined);
    return run && (yield* readRunBranches(graph, [run]))[run.id]?.subject;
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
