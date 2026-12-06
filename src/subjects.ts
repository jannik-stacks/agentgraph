import { Context, Duration, Effect, Layer, Schema, Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import type { RequestHost } from './define.ts';
import { Flag } from './exec.ts';
import { Applied, Event, Issue, makeSubject, PositiveInt, RunLink, type Subject } from './event.ts';
import { Draft, OptionalText } from './proposal.ts';
import type { PluginRequest } from './requests.ts';
import { NewsCursor } from './schemas.ts';
import { Checkout, PushReceipt, Run, Write } from './types.ts';

const { TaggedError: makeErrorClass } = Schema;
export class TrackerError extends makeErrorClass<TrackerError>()('TrackerError', {
  status: Schema.optionalKey(Schema.Number),
  message: Schema.String,
  moved: Flag,
  busy: Flag,
}) {}

const SubjectRead = Schema.Struct({ ...Issue.fields, events: Schema.mutable(Schema.Array(Event)) });

export const ReadSubject = Rpc.make('subject.read', { success: SubjectRead, error: TrackerError });

export type IssueWithPull = NonNullable<Rpc.Payload<typeof ReadContext>['read']>;

export const getEvents = (t: Pick<IssueWithPull, 'issue' | 'pull'>) => [t.issue, t.pull].flatMap(x => x?.events ?? []);

export const ReadContext = Rpc.make('subject.context', {
  payload: {
    read: Schema.optionalKey(
      Schema.Struct({
        issue: SubjectRead,
        pull: Schema.optionalKey(SubjectRead),
        calls: Schema.optionalKey(Schema.Array(Event)),
      })
    ),
    listing: Schema.optionalKey(Schema.Array(Issue)),
    run: Schema.optionalKey(
      Schema.Struct({
        ...Struct.pick(Run.fields, ['started', 'sessions']),
        since: Schema.String,
        base: Schema.String,
        branch: OptionalText,
        pulled: Schema.Boolean,
        answering: Schema.Boolean,
      })
    ),
    cursors: Schema.optionalKey(Schema.Array(NewsCursor)),
    remarks: Schema.optionalKey(Schema.Array(Event)),
    aside: Schema.optionalKey(
      Schema.Struct({
        open: Schema.Boolean,
        step: Schema.String,
        ref: OptionalText,
        pr: Schema.optionalKey(Schema.Struct(Struct.pick(Issue.fields, ['number', 'state']))),
      })
    ),
    gain: Schema.optionalKey(
      Schema.Struct({
        base: Schema.String,
        from: Schema.String,
        onto: Schema.String,
        log: Schema.String,
        diff: Schema.String,
        issues: Schema.Array(Issue),
        tried: Schema.Array(PositiveInt),
      })
    ),
  },
  success: Schema.Struct({
    context: Schema.String,
    request: Schema.optionalKey(Schema.Struct({ text: Schema.String, context: Schema.String })),
    news: Schema.Array(Schema.Struct({ text: Schema.String, cursor: NewsCursor })),
    filed: OptionalText,
    ask: OptionalText,
    branch: OptionalText,
    answer: OptionalText,
    header: OptionalText,
    gain: OptionalText,
    need: Schema.optionalKey(Schema.Array(PositiveInt)),
  }),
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

export const ReadBase = Rpc.make('checkout.base', {
  payload: {
    workflow: Schema.String,
    run: Schema.String,
    stacks: Schema.Boolean,
    template: OptionalText,
    base: OptionalText,
    issue: Issue,
    listing: Schema.optionalKey(Schema.Array(Issue)),
    runs: Schema.Array(Run.mapFields(Struct.omit(['meta']))),
    taken: Schema.Array(Schema.String),
    issues: Schema.Array(SubjectRead),
    tried: Schema.Array(PositiveInt),
  },
  success: Schema.Union([
    Schema.Struct({ need: Schema.NonEmptyArray(PositiveInt) }),
    Schema.Struct({
      base: Schema.String,
      ref: Schema.String,
      branch: OptionalText,
      fresh: Flag,
      stackBase: Run.fields.stackBase,
      feedback: OptionalText,
    }),
  ]),
  error: TrackerError,
});

export const FindHolds = Rpc.make('runs.held', {
  payload: {
    listing: Schema.Array(Issue),
    stacks: Schema.Boolean,
    runs: Schema.Array(Run.mapFields(Struct.omit(['meta']))),
    live: Schema.Array(Schema.Struct({ id: Schema.String, template: Schema.String })),
    issues: Schema.Array(Issue),
    tried: Schema.Array(PositiveInt),
  },
  success: Schema.Struct({
    held: Schema.Record(Schema.String, Schema.String),
    need: Schema.optionalKey(Schema.Array(PositiveInt)),
  }),
  error: TrackerError,
});

export const CheckoutCredential = Schema.Struct({
  url: Schema.String.check(Schema.isPattern(/^https:\/\/[^\s"]+\/$/)),
  header: Schema.String.check(Schema.isPattern(/^[^\r\n]+$/)),
});

export const ReadCheckoutToken = Rpc.make('checkout.token', {
  success: Schema.Record(Schema.String, Schema.String),
  error: TrackerError,
});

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
  payload: { proposal: Draft, link: Schema.optionalKey(RunLink), checkout: Schema.optionalKey(Checkout) },
  success: Schema.Struct({
    ...Applied.fields,
    checkout: Schema.optionalKey(Checkout.mapFields(Struct.pick(['head', 'published']))),
  }),
  error: TrackerError,
});

export const SettleSubject = Rpc.make('subject.settle', {
  payload: {
    writes: Schema.Array(Schema.Struct({ ...Write.fields, operation: Schema.String })),
    replies: Schema.optionalKey(
      Schema.Array(Schema.Struct({ ...Struct.pick(Write.fields, ['on', 'answers']), operation: Schema.String }))
    ),
    traced: Schema.Array(Applied),
    link: RunLink,
    aside: Flag,
    pushed: Schema.optionalKey(PushReceipt),
  },
  success: Schema.Struct({
    applied: Schema.Array(Applied),
    start: Schema.Array(Schema.Struct({ issue: PositiveInt, operation: Schema.String })),
    error: Schema.optionalKey(TrackerError),
  }),
  error: TrackerError,
});

export const SaySubject = Rpc.make('subject.say', { payload: { text: Schema.NonEmptyString }, error: TrackerError });

export const onBranch = { branch: Schema.optionalKey(Schema.String) };

export const SubjectClose = Rpc.make('subject.close', {
  payload: onBranch,
  success: Schema.mutable(Schema.Array(PositiveInt)),
  error: TrackerError,
});

const trackerSpaces = new Set(['subject', 'subjects', 'checkout', 'tracker', 'pull', 'runs']);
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
    tracker: NonNullable<RequestHost['tracker']>;
  }
>()('agentgraph/Subjects') {}

export const makeSubjectsLayer = (
  tracker: NonNullable<RequestHost['tracker']>,
  open: (subject: Subject | undefined, operation: string) => Pick<RequestHost, 'call'>,
  handles: (request: PluginRequest) => boolean
) => {
  const send: Subjects['Service']['send'] = (request, payload, subject, operation) =>
    Effect.flatMap(currentRunLinkRef, link =>
      Effect.tryPromise({
        try: () =>
          open(subject, operation ?? link?.operation ?? crypto.randomUUID()).call(request, payload) as Promise<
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
    })
  );
};

export const runSubjectRequest = <R extends PluginRequest>(
  request: R,
  issue: number,
  payload: Rpc.Payload<R>,
  operation?: string
) => Effect.flatMap(Subjects, s => s.send(request, payload, makeSubject(s.tracker, issue), operation));

export const readContext = (subject: Subject, payload: Rpc.Payload<typeof ReadContext>) =>
  Effect.flatMap(Subjects, s => s.send(ReadContext, payload, subject));

export const readSubject = (n: Subject | number) =>
  Effect.flatMap(Subjects, s => s.read(typeof n === 'number' ? makeSubject(s.tracker, n) : n));
export const readNeededSubjects = <A extends object, E, R>(
  ask: (read: { issues: (typeof SubjectRead.Type)[]; tried: number[] }) => Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    const read = { issues: [] as (typeof SubjectRead.Type)[], tried: [] as number[] };
    for (let answer = yield* ask(read); ; answer = yield* ask(read)) {
      const wanted: number[] = 'need' in answer && Array.isArray(answer.need) ? answer.need : [];
      if (!wanted.length) return answer as Exclude<A, { need: readonly [number, ...number[]] }>;
      const need = [...new Set(wanted)].filter(n => !read.tried.includes(n));
      if (!need.length)
        return yield* new TrackerError({
          message: `the plugin asked again for ${wanted.map(n => `#${n}`).join(', ')}, which it was given`,
        });
      read.tried.push(...need);
      read.issues.push(...(yield* Effect.filterMapEffect(need, n => Effect.result(readSubject(n)))));
    }
  });
export const findSubjects = (filter: SubjectFilter = {}) => Effect.flatMap(Subjects, s => s.find(filter));

export const makeOpenListing = (landed: Effect.Effect<void> = Effect.void) =>
  Effect.gen(function* () {
    const subjects = yield* Subjects;
    const [fill, drop] = yield* Effect.cachedInvalidateWithTTL(subjects.find({ state: 'open' }), Duration.infinity);
    let generation = 0;
    const listing: typeof fill = Effect.suspend(() => {
      const fetchedIn = generation;
      return Effect.flatMap(fill, open => (fetchedIn === generation ? Effect.succeed(open) : listing));
    });
    const cached = Subjects.of({
      ...subjects,
      send: (request, payload, subject, operation) =>
        Effect.tap(subjects.send(request, payload, subject, operation), a =>
          [a, ...(Schema.is(SettleSubject.successSchema)(a) ? a.applied : [])].some(w => Schema.is(Applied)(w) && w.ok)
            ? Effect.all([drop, Effect.sync(() => generation++), landed])
            : Effect.void
        ),
    });
    return { listing, cached };
  });

export const writeSubject = (issue: number, proposal: typeof Draft.Type, work?: Checkout) =>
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
        return work?.published && applied.ok ? { ...applied, id: work.published } : applied;
      }
    );
    return work ? Effect.uninterruptible(write) : write;
  });
