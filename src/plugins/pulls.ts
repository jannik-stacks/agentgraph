import { Effect, Schema, Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import { isSameSubject, makeSubject, PositiveInt } from '../event.ts';
import { Comment, type Event, findBranchPull, type Issue } from './events.ts';
import type { PluginRequest } from '../requests.ts';
import { fileStore, Store } from '../store.ts';
import {
  makeTrackerError,
  onBranch,
  readSubject,
  runSubjectRequest,
  SubjectClose,
  Subjects,
  TrackerError,
} from '../subjects.ts';
import type { Run } from '../record.ts';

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

export const splitApprovalNote = (m: Event): Event[] =>
  m.kind === 'approved' && m.trusted && m.comment?.body.trim()
    ? [
        { ...m, comment: { ...m.comment, body: '' } },
        { ...m, id: `${m.id}-note`, kind: 'comment', review: true },
      ]
    : [m];

export const findPull = (issues: readonly Issue[], n: number, branch: string | undefined) => {
  const own = issues.find(t => t.number === n && t.pull);
  return findBranchPull(own ? [own] : [...issues], own?.pull?.branch ?? branch);
};

const readRuns = (data: string) =>
  Effect.flatMap(Store, s => s.list()).pipe(Effect.provide(fileStore(data)), Effect.mapError(makeTrackerError));

export const findNewestBranch = (runs: readonly Run[]) =>
  runs
    .filter(r => r.checkout?.branch)
    .toSorted((a, b) => a.started.localeCompare(b.started))
    .at(-1)?.checkout?.branch;

export const findBranch = (data: string, issue: number) =>
  Effect.flatMap(Subjects, ({ tracker }) =>
    Effect.map(readRuns(data), runs =>
      findNewestBranch(runs.filter(r => isSameSubject(r, { subject: makeSubject(tracker, issue) })))
    )
  );

export const findBranchSubject = (data: string, branch: string) =>
  Effect.map(readRuns(data), runs => runs.find(r => r.checkout?.branch === branch)?.subject);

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
    const subject = branch === undefined ? undefined : yield* findBranchSubject(data, branch);
    return subject === undefined ? [] : yield* runSubjectRequest(SubjectClose, subject, {});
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
