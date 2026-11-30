import { Context, Effect, Layer, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import type { RequestHost } from './define.ts';
import { Event, Issue, makeSubject, PositiveInt, type Subject } from './event.ts';
import type { PluginRequest } from './requests.ts';
import { TrackerError } from './types.ts';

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

export const routed: ReadonlySet<string> = new Set([ReadSubject, FindSubjects, ReadEvents, ReadBase].map(r => r._tag));
export type SubjectFilter = Rpc.Payload<typeof FindSubjects>;

type Sent<R extends PluginRequest> = Effect.Effect<Rpc.Success<R>, TrackerError>;

export const makeTrackerError = (e: unknown) =>
  e instanceof TrackerError ? e : new TrackerError({ message: e instanceof Error ? e.message : String(e) });

export class Subjects extends Context.Service<
  Subjects,
  {
    read: (subject: Subject) => Sent<typeof ReadSubject>;
    find: (filter: SubjectFilter) => Sent<typeof FindSubjects>;
    events: (cursor: string, columns?: readonly string[]) => Sent<typeof ReadEvents>;
    base: Sent<typeof ReadBase>;
    tracker: NonNullable<RequestHost['tracker']>;
  }
>()('agentgraph/Subjects') {}

export const makeSubjectsLayer = (
  tracker: NonNullable<RequestHost['tracker']>,
  open: (subject: Subject | undefined) => Pick<RequestHost, 'need'>
) => {
  const send = <R extends PluginRequest>(request: R, payload: unknown, subject?: Subject): Sent<R> =>
    Effect.tryPromise({
      try: () => open(subject).need(request._tag, payload, request) as Promise<Rpc.Success<R>>,
      catch: makeTrackerError,
    });
  return Layer.succeed(
    Subjects,
    Subjects.of({
      tracker,
      read: subject => send(ReadSubject, undefined, subject),
      find: filter => send(FindSubjects, filter),
      events: (cursor, columns) => send(ReadEvents, { cursor, ...(columns && { columns }) }),
      base: send(ReadBase, undefined),
    })
  );
};

export const readSubject = (n: Subject | number) =>
  Effect.flatMap(Subjects, s => s.read(typeof n === 'number' ? makeSubject(s.tracker, n) : n));
export const findSubjects = (filter: SubjectFilter = {}) => Effect.flatMap(Subjects, s => s.find(filter));
export const readSubjectEvents = (cursor: string, columns?: readonly string[]) =>
  Effect.flatMap(Subjects, s => s.events(cursor, columns));
export const readCheckoutBase = Effect.flatMap(Subjects, s => s.base);
