import { randomUUID } from 'node:crypto';
import { Context, Effect, Layer, Schema, Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import type { RequestHost } from './define.ts';
import { Applied, Event, Issue, makeSubject, PositiveInt, RunLink, type Subject } from './event.ts';
import { JsonValue } from './meta.ts';
import { OptionalText, Proposal } from './proposal.ts';
import { type PluginRequest, Status } from './requests.ts';
import { Checkout, Plan, Run, TrackerError } from './types.ts';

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

const Pull = Schema.Struct({ number: PositiveInt, open: Schema.Boolean, ...Issue.fields.pull.schema.fields });
export type Pull = typeof Pull.Type;
export const makePulls = (issues: readonly Issue[]): Pull[] =>
  issues.flatMap(({ number, pull, state }) => (pull ? [{ number, ...pull, open: state === 'open' }] : []));

const naming = Struct.map({ parent: PositiveInt, branch: Schema.String, template: Schema.String }, Schema.optional);
export const ReadBranches = Rpc.make('branches.read', {
  payload: {
    runs: Schema.Array(Schema.Struct({ id: Schema.String, issue: PositiveInt, ...naming })),
    pulls: Schema.optionalKey(Schema.Array(Pull)),
  },
  success: Schema.Record(Schema.String, Schema.Struct({ branch: Schema.String, pulls: Schema.Array(Pull) })),
  error: TrackerError,
});

const Ref = { id: Schema.String, issue: PositiveInt, workflow: Schema.String, started: Schema.String };
const Placing = {
  stacks: Schema.Boolean,
  run: Schema.Struct({
    ...Ref,
    ...Struct.pick(naming, ['parent', 'template']),
    ...Struct.pick({ ...Issue.fields, ...Run.fields }, ['stacksOn', 'dependsOn', 'stackBase', 'checkout', 'plan']),
  }),
  saved: Schema.Array(Schema.Struct({ ...Ref, branch: Schema.String })),
  open: Schema.optionalKey(
    Schema.Array(Schema.Struct(Struct.pick(Issue.fields, ['number', 'state', 'parent', 'pull'])))
  ),
};
export const ReadPlan = Rpc.make('plan.read', {
  payload: Placing,
  success: Schema.Struct({ ...Plan.fields, hold: OptionalText, stackBase: Run.fields.stackBase }),
  error: TrackerError,
});
export const ReadFollow = Rpc.make('follow.read', {
  payload: Placing,
  success: Schema.Struct({
    ...Struct.map(
      { branch: Schema.String, tip: Schema.String, base: Schema.String, head: Schema.String, pull: PositiveInt },
      Schema.optionalKey
    ),
    retarget: Schema.optionalKey(Proposal),
  }),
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
    push: Schema.optionalKey(Schema.String),
    links: Schema.optionalKey(Schema.Literal(true)),
    local: Schema.optionalKey(Schema.Literal(true)),
  }),
  error: TrackerError,
});

export const WriteSubject = Rpc.make('subject.write', {
  payload: { proposal: Proposal, link: Schema.optionalKey(RunLink), checkout: Schema.optionalKey(Checkout) },
  success: Schema.Struct({
    ...Applied.fields,
    checkout: Schema.optionalKey(Checkout.mapFields(Struct.pick(['head', 'published']))),
  }),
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

export const onBranch = { branch: Schema.optionalKey(Schema.String) };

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

const trackerSpaces = new Set(['subject', 'subjects', 'checkout', 'tracker', 'pull']);
export const isRouted = (tag: string) => trackerSpaces.has(tag.split('.')[0]!);
export type SubjectFilter = Rpc.Payload<typeof FindSubjects>;

type Sent<R extends PluginRequest> = Effect.Effect<Rpc.Success<R>, TrackerError>;

export const makeTrackerError = (e: unknown) =>
  e instanceof TrackerError ? e : new TrackerError({ message: e instanceof Error ? e.message : String(e) });

export const currentRunLinkRef = Context.Reference<RunLink | undefined>('agentgraph/currentRunLink', {
  defaultValue: () => undefined,
});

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
  Effect.flatMap(currentRunLinkRef, link => {
    const write = Effect.map(
      runSubjectRequest(WriteSubject, issue, {
        proposal,
        ...(link && { link }),
        ...(work && { checkout: Struct.pick(work, Struct.keys(Checkout.fields)) }),
      }),
      ({ checkout, ...applied }) => {
        if (work && checkout) {
          delete work.head;
          delete work.published;
          Object.assign(work, checkout);
        }
        return applied;
      }
    );
    return work ? Effect.uninterruptible(write) : write;
  });

export const writeProposal = (issue: number, proposal: Proposal) =>
  writeSubject(issue, proposal).pipe(
    Effect.filterOrFail(
      applied => applied.ok,
      applied => new TrackerError({ message: applied.reason ?? `${proposal.kind} was refused` })
    )
  );
