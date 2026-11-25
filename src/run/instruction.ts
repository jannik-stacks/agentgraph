import { randomUUID } from 'node:crypto';
import { Effect, Stream } from 'effect';
import { Tracker, findBranchPull, formatAgentComment, parseAgentRequest } from '../tracker.ts';
import type { Comment, Event } from '../event.ts';
import type { Proposal } from '../proposal.ts';
import { type Graph } from '../folder.ts';
import { Store } from '../store.ts';
import { transition, isRunDone } from '../workflow.ts';
import { type Services } from './execute.ts';
import { formatRunBranch, findRouter } from './events.ts';
import { runLaterChecks } from './evaluate.ts';
import { isParked, writeMovedStatus } from './settle.ts';
import { findUndispatchable, startProposedRun } from './start.ts';
import { type Run, type RunRecord, type StoreError, TrackerError } from '../types.ts';

import { parseRunMeta, syncIssue } from './sync.ts';

const spokenByCli = (issue: number, text: string, at: string, parent?: Comment): Event => ({
  id: randomUUID(),
  issue,
  kind: 'comment',
  actor: 'cli',
  bot: false,
  trusted: true,
  at,
  source: 'cli',
  comment: {
    id: '',
    author: 'cli',
    body: formatAgentComment(text),
    agentRequest: parseAgentRequest(text),
    at,
    ...(parent && { path: parent.path!, line: parent.line, under: parent.under ?? parent.id }),
  },
});

export type Instruction =
  | { kind: 'say'; issue: number; text: string; comment?: string }
  | ({ kind: 'dispatch'; text?: string } & Omit<Extract<Proposal, { kind: 'run' }>, 'kind'>)
  | { kind: 'check'; checks: readonly string[]; workflow?: string; issue?: number }
  | ({ kind: 'resume' } & (Pick<Run, 'id'> | { parked: true }));

export const runInstruction = (
  graph: Graph,
  instruction: Instruction,
  meta?: Run['meta']
): Effect.Effect<RunRecord[], TrackerError | StoreError, Services> =>
  Effect.gen(function* () {
    const supplied = yield* parseRunMeta(meta);
    if (instruction.kind === 'resume') {
      const store = yield* Store;
      const runs = yield* store.list();
      const selected = 'id' in instruction ? runs.filter(r => r.id === instruction.id) : runs.filter(isParked);
      if ('id' in instruction && !selected.length)
        return yield* new TrackerError({ message: `no run ${instruction.id}` });
      return yield* Effect.forEach(selected, before =>
        Effect.gen(function* () {
          yield* store.lock(before.id);
          const run = yield* store.get(before.id);
          if (!run || !isParked(run))
            return yield* new TrackerError({ message: `run ${before.id} is not parked by an engine error` });
          const workflow = graph.workflows[run.workflow];
          if (!workflow?.steps.some(s => s.name === run.step))
            return yield* new TrackerError({ message: `the graph has no step ${run.workflow}/${run.step}` });
          const outcome = { kind: 'answer', text: '' } as const;
          const next = yield* writeMovedStatus(workflow, run, transition(workflow, run, outcome), graph);
          yield* store.trace(run.id, {
            at: new Date().toISOString(),
            step: run.step,
            outcome,
            run: { step: next.step, status: next.status, tries: next.tries, rounds: next.rounds },
          });
          yield* store.put(next);
          return next;
        }).pipe(Effect.scoped)
      );
    }
    if (instruction.kind === 'check') {
      const { checks, kind: _kind, ...where } = instruction;
      const unknown = checks.filter(name => !(name in graph.checks));
      if (unknown.length) return yield* new TrackerError({ message: `the graph has no check ${unknown.join(', ')}` });
      const ended = (yield* Effect.flatMap(Store, s => s.listRecords(where))).filter(isRunDone);
      const runs = yield* Effect.forEach(ended, r => runLaterChecks(graph, r.id, [...checks]), {
        concurrency: graph.limits.parallel,
      });
      return runs.filter(r => r !== undefined);
    }
    if (instruction.kind === 'dispatch') {
      const { text, ...p } = { ...instruction, kind: 'run' as const };
      const refused = yield* findUndispatchable(graph, { id: 'cli' }, [p], true);
      if (refused.length) return yield* new TrackerError({ message: refused[0]!.reason! });
      const child = yield* startProposedRun(graph, { id: 'cli' }, p, {
        ...(text && { said: [{ issue: p.issue }] }),
        ...supplied,
      });
      if (!child)
        return yield* new TrackerError({
          message: `could not start ${p.workflow} on #${p.issue}: its run id was taken`,
        });
      if (text)
        yield* Effect.flatMap(Store, s =>
          s.trace(child.id, {
            at: child.started,
            step: child.step,
            spoken: spokenByCli(p.issue, text, child.started),
            ...supplied,
          })
        );
      return [child];
    }
    if (!findRouter(graph)) return yield* new TrackerError({ message: 'graph has no router workflow' });
    const tracker = yield* Tracker;
    const issue = yield* tracker.issue(instruction.issue);
    const parent =
      instruction.comment === undefined
        ? undefined
        : issue.events.find(m => m.comment?.id === instruction.comment)?.comment;
    if (instruction.comment !== undefined && (!issue.pull || parent?.path === undefined))
      return yield* new TrackerError({ message: `no review comment ${instruction.comment} on #${issue.number}` });
    const at = new Date().toISOString();
    const event = spokenByCli(issue.number, instruction.text, at, parent);
    const runs = yield* Effect.flatMap(Store, s => s.list());
    const open = yield* tracker.issues({ state: 'open' });
    const owner = runs.find(
      r => findBranchPull(open, formatRunBranch(graph.workflows[r.workflow], r, open))?.number === issue.number
    );
    const target = runs
      .filter(
        r =>
          !isRunDone(r) && r.issue === (owner?.issue ?? issue.number) && graph.workflows[r.workflow]?.on.issue_comment
      )
      .sort((a, b) => a.started.localeCompare(b.started))
      .at(-1);
    if (target)
      yield* Effect.flatMap(Store, store =>
        store.trace(target.id, { at, step: target.step, spoken: event, ...supplied })
      );
    return yield* syncIssue(graph, owner?.issue ?? issue.number, true, 0, supplied.meta).pipe(
      Effect.provideService(Tracker, {
        ...tracker,
        since: () => Stream.make(event),
      })
    );
  });
