import { randomUUID } from 'node:crypto';
import { Context, Effect, Layer, Schema, Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import type { RequestHost } from './define.ts';
import { Applied, Comment, Event, Issue, makeSubject, PositiveInt, RunLink, type Subject } from './event.ts';
import { JsonValue } from './meta.ts';
import { Proposal } from './proposal.ts';
import { type PluginRequest, Status } from './requests.ts';
import { type Checkout, TrackerError } from './types.ts';

export const ReadSubject = Rpc.make('subject.read', {
  success: Schema.Struct({ ...Issue.fields, events: Schema.mutable(Schema.Array(Event)) }),
  error: TrackerError,
});

export const FindSubjects = Rpc.make('subjects.find', {
  payload: {
    query: Schema.optionalKey(Schema.String),
    state: Schema.optionalKey(Schema.Literals(['open', 'closed', 'merged', 'all'])),
    labels: Schema.optionalKey(Schema.Array(Schema.String)),
    parent: Schema.optionalKey(PositiveInt),
    branch: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  },
  success: Schema.mutable(Schema.Array(Issue)),
  error: TrackerError,
});

export const ReadEvents = Rpc.make('subjects.events', {
  payload: { cursor: Schema.String, columns: Schema.optionalKey(Schema.Array(Schema.String)) },
  success: Schema.mutable(Schema.Array(Event)),
  error: TrackerError,
});

export const ReadBase = Rpc.make('checkout.base', { success: Schema.String, error: TrackerError });

export const ReadCheckoutToken = Rpc.make('checkout.token', { success: Schema.String, error: TrackerError });

export const ReadTracker = Rpc.make('tracker.read', {
  success: Schema.Struct({
    origin: Schema.String,
    mirror: Schema.optionalKey(Schema.String),
    links: Schema.optionalKey(Schema.Literal(true)),
    local: Schema.optionalKey(Schema.Literal(true)),
  }),
  error: TrackerError,
});

export const WriteSubject = Rpc.make('subject.write', {
  payload: { proposal: Proposal, link: Schema.optionalKey(RunLink), checkout: Schema.optionalKey(Schema.String) },
  success: Applied,
  error: TrackerError,
});

export const FindWrite = Rpc.make('subject.findWrite', {
  payload: { proposal: Proposal },
  success: Schema.UndefinedOr(Applied),
  error: TrackerError,
});

export const SetStatus = Rpc.make('subject.setStatus', {
  payload: { to: Status, names: Schema.optionalKey(Schema.Record(Status, Schema.optionalKey(Schema.String))) },
  error: TrackerError,
});

export const SetHeader = Rpc.make('subject.setHeader', { payload: { header: Schema.String }, error: TrackerError });

const onBranch = { branch: Schema.optionalKey(Schema.String) };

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

export const SubjectClose = Rpc.make('subject.close', {
  payload: onBranch,
  success: Schema.mutable(Schema.Array(PositiveInt)),
  error: TrackerError,
});

export const SubjectReadData = Rpc.make('subject.readData', {
  success: Schema.Record(Schema.String, JsonValue),
  error: TrackerError,
});

export const SubjectWriteData = Rpc.make('subject.writeData', {
  payload: { owner: Schema.String, value: JsonValue },
  error: TrackerError,
});

export const routed: ReadonlySet<string> = new Set(
  [
    ReadSubject,
    FindSubjects,
    ReadEvents,
    ReadBase,
    ReadCheckoutToken,
    ReadTracker,
    WriteSubject,
    FindWrite,
    SetStatus,
    SetHeader,
    PullRead,
    PullReview,
    PullMerge,
    PullExport,
    SubjectClose,
    SubjectReadData,
    SubjectWriteData,
  ].map(r => r._tag)
);
export type SubjectFilter = Rpc.Payload<typeof FindSubjects>;

type Sent<R extends PluginRequest> = Effect.Effect<Rpc.Success<R>, TrackerError>;

export const makeTrackerError = (e: unknown) =>
  e instanceof TrackerError ? e : new TrackerError({ message: e instanceof Error ? e.message : String(e) });

export const currentRunLinkRef = Context.Reference<RunLink | undefined>('agentgraph/currentRunLink', {
  defaultValue: () => undefined,
});

const leases = new Map<string, Checkout>();

export const useCheckoutLease = (work: Checkout) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const lease = randomUUID();
      leases.set(lease, work);
      return lease;
    }),
    lease => Effect.sync(() => leases.delete(lease))
  );

export const readLease = (lease: string | undefined) => {
  if (lease === undefined) return undefined;
  const work = leases.get(lease);
  if (!work) throw new TrackerError({ message: `the checkout lease ${lease} is not held` });
  return work;
};

export class Subjects extends Context.Service<
  Subjects,
  {
    send: <R extends PluginRequest>(
      request: R,
      payload: Rpc.Payload<R>,
      subject?: Subject,
      operation?: string
    ) => Sent<R>;
    handles: (request: PluginRequest) => boolean;
    read: (subject: Subject) => Sent<typeof ReadSubject>;
    find: (filter: SubjectFilter) => Sent<typeof FindSubjects>;
    events: (cursor: string, columns?: readonly string[]) => Sent<typeof ReadEvents>;
    base: Sent<typeof ReadBase>;
    tracker: NonNullable<RequestHost['tracker']>;
  }
>()('agentgraph/Subjects') {}

export const makeSubjectsLayer = (
  tracker: NonNullable<RequestHost['tracker']>,
  open: (subject: Subject | undefined, operation: string) => Pick<RequestHost, 'need'>,
  handles: (request: PluginRequest) => boolean
) => {
  const send: Subjects['Service']['send'] = (request, payload, subject, operation) =>
    Effect.flatMap(currentRunLinkRef, link =>
      Effect.tryPromise({
        try: () =>
          open(subject, operation ?? link?.operation ?? randomUUID()).need(request._tag, payload, request) as Promise<
            Rpc.Success<typeof request>
          >,
        catch: makeTrackerError,
      })
    );
  return Layer.succeed(
    Subjects,
    Subjects.of({
      tracker,
      send,
      handles,
      read: subject => send(ReadSubject, undefined, subject),
      find: filter => send(FindSubjects, filter),
      events: (cursor, columns) => send(ReadEvents, { cursor, ...(columns && { columns }) }),
      base: send(ReadBase, undefined),
    })
  );
};

export const runSubjectRequest = <R extends PluginRequest>(
  request: R,
  issue: number,
  payload: Rpc.Payload<R>,
  operation?: string
) => Effect.flatMap(Subjects, s => s.send(request, payload, makeSubject(s.tracker, issue), operation));

export const readSubject = (n: Subject | number) =>
  Effect.flatMap(Subjects, s => s.read(typeof n === 'number' ? makeSubject(s.tracker, n) : n));
export const findSubjects = (filter: SubjectFilter = {}) => Effect.flatMap(Subjects, s => s.find(filter));
export const readSubjectEvents = (cursor: string, columns?: readonly string[]) =>
  Effect.flatMap(Subjects, s => s.events(cursor, columns));
export const readCheckoutBase = Effect.flatMap(Subjects, s => s.base);

export const writeSubject = (issue: number, proposal: Proposal, work?: Checkout) =>
  Effect.scoped(
    Effect.gen(function* () {
      const link = yield* currentRunLinkRef;
      const checkout = work && (yield* useCheckoutLease(work));
      return yield* runSubjectRequest(WriteSubject, issue, {
        proposal,
        ...(link && { link }),
        ...(checkout && { checkout }),
      });
    })
  );

export const writeProposal = (issue: number, proposal: Proposal) =>
  writeSubject(issue, proposal).pipe(
    Effect.filterOrFail(
      applied => applied.ok,
      applied => new TrackerError({ message: applied.reason ?? `${proposal.kind} was refused` })
    )
  );
