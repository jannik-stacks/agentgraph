import { Effect, Schema, Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import { Comment, findBranchPull, type Issue, isRunOn, PositiveInt, readIssueNumber } from '../event.ts';
import { definePlugin, optional } from '../plugin.ts';
import type { PluginRequest } from '../requests.ts';
import { fileStore, Store } from '../store.ts';
import {
  FindSubjects,
  makeTrackerError,
  onBranch,
  ReadBranches,
  readSubject,
  runSubjectRequest,
  SubjectClose,
} from '../subjects.ts';
import { TrackerError } from '../types.ts';
import { formatTemplate } from '../workflow.ts';

export const PullRead = Rpc.make('pull.read', {
  payload: onBranch,
  success: Schema.UndefinedOr(Schema.Struct({ number: PositiveInt, diff: Schema.String })),
  error: TrackerError,
});

export const PullReview = Rpc.make('pull.review', {
  payload: {
    ...onBranch,
    kind: Schema.Literals(['approved', 'changes_requested', 'comment']),
    comment: Schema.Struct(Struct.pick(Comment.fields, ['body', 'path', 'line'])),
  },
  error: TrackerError,
});

export const PullMerge = Rpc.make('pull.merge', {
  payload: onBranch,
  success: Schema.Struct({ base: Schema.String, head: Schema.String, branch: Schema.String }),
  error: TrackerError,
});

export const PullExport = Rpc.make('pull.export', {
  payload: {
    ...onBranch,
    checkout: Schema.String,
    as: Schema.optionalKey(Schema.String),
    patch: Schema.optionalKey(Schema.String),
    auto: Schema.optionalKey(Schema.Boolean),
  },
  success: Schema.UndefinedOr(
    Schema.Union([
      Schema.Struct({ ref: Schema.String, base: Schema.String, stat: Schema.String }),
      Schema.Struct({ why: Schema.String }),
    ])
  ),
  error: TrackerError,
});

export const findPull = (issues: readonly Issue[], n: number, branch: string | undefined) => {
  const own = issues.find(t => t.number === n && t.pull);
  return findBranchPull(own ? [own] : issues, own?.pull?.branch ?? branch);
};

const readRuns = (data: string) =>
  Effect.flatMap(Store, s => s.list()).pipe(Effect.provide(fileStore(data)), Effect.mapError(makeTrackerError));

export const findBranch = (data: string, issue: number) =>
  Effect.map(
    readRuns(data),
    runs =>
      runs
        .filter(r => isRunOn(r, issue) && r.checkout?.branch)
        .toSorted((a, b) => a.started.localeCompare(b.started))
        .at(-1)?.checkout?.branch
  );

export const findBranchIssue = (data: string, branch: string) =>
  Effect.map(
    readRuns(data),
    runs => runs.filter(r => r.checkout?.branch === branch).map(r => readIssueNumber(r.subject))[0]
  );

export const runPullRequest = <R extends PluginRequest>(
  request: R,
  data: string,
  issue: number,
  payload: Omit<Rpc.Payload<R>, 'branch'>
) =>
  Effect.flatMap(findBranch(data, issue), branch =>
    runSubjectRequest(request, issue, { ...payload, ...(branch && { branch }) } as Rpc.Payload<R>)
  );

const writeBranchIssueClosed = (data: string, branch: string | undefined) =>
  Effect.gen(function* () {
    const issue = branch === undefined ? undefined : yield* findBranchIssue(data, branch);
    return issue === undefined ? [] : yield* runSubjectRequest(SubjectClose, issue, {});
  });

export const mergePull = (data: string, issue: number) =>
  Effect.gen(function* () {
    const pull = yield* runPullRequest(PullMerge, data, issue, {});
    yield* writeBranchIssueClosed(data, pull.branch);
    return pull;
  });

export const writeClosedIssue = (data: string, issue: number) =>
  Effect.gen(function* () {
    const closed = yield* runPullRequest(SubjectClose, data, issue, {});
    const own = yield* Effect.map(readSubject(issue), t => t.pull?.branch).pipe(Effect.orElseSucceed(() => undefined));
    const moved = yield* writeBranchIssueClosed(data, own ?? (yield* findBranch(data, issue)));
    return [...new Set([...closed, ...moved])];
  });

const nameBranch = (
  { subject, workflow, checkout }: Rpc.Payload<typeof ReadBranches>['runs'][number],
  templates: Rpc.Payload<typeof ReadBranches>['templates'],
  issues: readonly Issue[],
  n = readIssueNumber(subject)
) =>
  checkout?.branch ??
  (templates[workflow] === undefined
    ? undefined
    : formatTemplate(templates[workflow], issues.find(t => t.number === n) ?? { number: n }));

export default definePlugin({
  name: 'pulls',
  needs: { find: optional(FindSubjects) },
  handles: [ReadBranches],
  hooks: {
    'branches.read': async ({ runs, templates, subjects }, { needs }) => {
      const named = runs.map(r => [r.id, nameBranch(r, templates, subjects ?? [])] as const);
      const wanted = [...new Set(named.flatMap(([, branch]) => (branch === undefined ? [] : [branch])))];
      const found = subjects ?? (await Promise.all(wanted.map(branch => needs.find!({ branch })))).flat();
      return Object.fromEntries(
        named.flatMap(([id, branch]) => {
          const pull = findBranchPull(found, branch);
          return pull ? [[id, { ...Struct.pick(pull.pull, ['branch', 'base', 'head']), subject: pull.number }]] : [];
        })
      );
    },
  },
});
