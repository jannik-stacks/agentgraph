import { Effect, Struct } from 'effect';
import type { Rpc } from 'effect/rpc';
import { type Issue, isRunOn, makeSubject, readIssueNumber } from '../../event.ts';
import type { Graph } from '../../folder.ts';
import { Store } from '../../store.ts';
import { makePulls, ReadBranches, ReadFollow, type ReadPlan, Subjects } from '../../subjects.ts';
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

export const readWorkedPull = (graph: Graph, issue: Issue) =>
  Effect.gen(function* () {
    const run = (yield* (yield* Store).list())
      .filter(
        r => isRunOn(r, issue.number) && (r.checkout?.branch ?? graph.workflows[r.workflow]?.branch) !== undefined
      )
      .toSorted((a, b) => a.started.localeCompare(b.started))
      .at(-1);
    return run && (yield* readRunBranches(graph, [run], [issue], true))[run.id]?.pulls[0]?.number;
  });

const makeRef = (r: Run) => ({ ...Struct.pick(r, ['id', 'workflow', 'started']), issue: readIssueNumber(r.subject) });

export const readPlacing = <R extends typeof ReadPlan | typeof ReadFollow>(
  request: R,
  graph: Graph,
  run: Run,
  { open, runs = [], ...o }: { issue?: Partial<Issue>; open?: readonly Issue[]; runs?: readonly Run[] } = {}
) =>
  Effect.flatMap(Subjects, s => {
    const issue = o.issue ?? open?.find(t => isRunOn(run, t.number));
    const on = request === ReadFollow ? run.stackBase?.pull : issue?.stacksOn;
    if (!s.handles(request))
      return Effect.succeed((run.checkout?.branch ? { branch: run.checkout.branch } : {}) as Rpc.Success<R>);
    const placing: Rpc.Payload<typeof ReadPlan> = {
      stacks: !!graph.stacks,
      run: {
        ...makeRef(run),
        ...Struct.pick(issue ?? {}, ['parent', 'stacksOn', 'dependsOn']),
        ...Struct.pick(run, ['stackBase', 'checkout', 'plan']),
        template: graph.workflows[run.workflow]?.branch,
      },
      saved: runs.flatMap(r => (r.checkout?.branch ? [{ ...makeRef(r), branch: r.checkout.branch }] : [])),
      ...(open && { open: open.map(t => Struct.pick(t, ['number', 'state', 'parent', 'pull'])) }),
    };
    return s.send(request, placing as Rpc.Payload<R>, on === undefined ? run.subject : makeSubject(s.tracker, on));
  });
