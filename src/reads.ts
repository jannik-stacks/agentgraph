import { Context, Effect, Layer, Record, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import type { RequestHost } from './define.ts';
import { makeDispatch, makeRouteKey, type Handlers } from './dispatch.ts';
import { Event, Issue, makeSubject, PositiveInt, type Subject } from './event.ts';
import { getSha } from './hash.ts';
import { type Binding, type PluginRequest, readRequest, runRequest } from './requests.ts';
import { TrackerError } from './types.ts';

const { TaggedError: makeErrorClass } = Schema;
export class ReadRefused extends makeErrorClass<ReadRefused>()('ReadRefused', {
  reason: Schema.String,
  status: Schema.optionalKey(Schema.Int),
}) {
  override get message() {
    return this.reason;
  }
}

export const ReadSubject = Rpc.make('subject.read', {
  success: Schema.Struct({ ...Issue.fields, events: Schema.mutable(Schema.Array(Event)) }),
  error: ReadRefused,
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
  error: ReadRefused,
});

export const ReadEvents = Rpc.make('subjects.events', {
  payload: { cursor: Schema.String, columns: Schema.optionalKey(Schema.Array(Schema.String)) },
  success: Schema.mutable(Schema.Array(Event)),
  error: ReadRefused,
});

export const ReadBase = Rpc.make('checkout.base', { success: Schema.String, error: ReadRefused });

const reads = { read: ReadSubject, find: FindSubjects, events: ReadEvents, base: ReadBase };
export const routed: ReadonlySet<string> = new Set(Record.values(reads).map(request => request._tag));
export type SubjectFilter = Rpc.Payload<typeof FindSubjects>;

type Sent<R extends PluginRequest> = Effect.Effect<Rpc.Success<R>, TrackerError>;

export const makeTrackerError = (e: unknown) =>
  e instanceof TrackerError ? e : new TrackerError({ message: e instanceof Error ? e.message : String(e) });

export class Subjects extends Context.Service<
  Subjects,
  {
    plugin: string;
    read: (subject: Subject) => Sent<typeof ReadSubject>;
    find: (filter: SubjectFilter) => Sent<typeof FindSubjects>;
    events: (cursor: string, columns?: readonly string[]) => Sent<typeof ReadEvents>;
    base: Sent<typeof ReadBase>;
    need: (request: string, payload: unknown) => Effect.Effect<unknown, TrackerError>;
  }
>()('agentgraph/Subjects') {}

type ReadHost = Omit<RequestHost, 'handled' | 'need' | keyof Binding>;

export const makeSubjectsLayer = <H>(
  {
    handlers,
    contexts,
  }: {
    handlers: Handlers;
    contexts: Record.ReadonlyRecord<string, (host: H) => Pick<ReadHost, 'settings' | 'env' | 'files' | 'log'>>;
  },
  plugin: string,
  host: H & { repo: string; dir?: string },
  trust?: readonly string[]
) => {
  const open = makeDispatch(handlers, (other): ReadHost => ({
    ...contexts[other]!(host),
    repo: host.repo,
    tracker: { ...(host.dir !== undefined && { dir: host.dir }), ...(trust && { trust }) },
    key: undefined,
    claim: async () => undefined,
    meta: { read: () => undefined },
    signal: new AbortController().signal,
    write: async (_, proposal) => ({ proposal, ok: false, reason: 'a read writes to no issue' }),
    readInstances: () => Promise.reject(new Error('instances.read is open to watches only')),
  }));
  const send = <R extends PluginRequest>(request: R, payload: unknown, subject?: Subject): Sent<R> => {
    const { name } = readRequest(request);
    const to = subject?.plugin ?? plugin;
    const handler = handlers.get(makeRouteKey(to, name));
    if (!handler) return Effect.fail(new TrackerError({ message: `plugin ${to} handles no ${name}` }));
    return Effect.tryPromise({
      try: () =>
        runRequest(`${name} to plugin ${to}`, request, 'encode', payload, encoded =>
          handler.handle(
            encoded,
            open(to, { caller: 'engine', subject, operation: getSha(JSON.stringify([name, subject, encoded])) })
          )
        ) as Promise<Rpc.Success<R>>,
      catch: e =>
        e instanceof ReadRefused
          ? new TrackerError({ message: e.reason, ...(e.status !== undefined && { status: e.status }) })
          : makeTrackerError(e),
    });
  };
  return Layer.succeed(
    Subjects,
    Subjects.of({
      plugin,
      read: subject => send(ReadSubject, undefined, subject),
      find: filter => send(FindSubjects, filter),
      events: (cursor, columns) => send(ReadEvents, { cursor, ...(columns && { columns }) }),
      base: send(ReadBase, undefined),
      need: (name, payload) => {
        const request = Record.values(reads).find(read => read._tag === name);
        return request
          ? send(request, payload)
          : Effect.fail(new TrackerError({ message: `${name} is not open to tools` }));
      },
    })
  );
};

export const readSubject = (n: Subject | number) =>
  Effect.flatMap(Subjects, s => s.read(typeof n === 'number' ? makeSubject(s, n) : n));
export const findSubjects = (filter: SubjectFilter = {}) => Effect.flatMap(Subjects, s => s.find(filter));
export const readSubjectEvents = (cursor: string, columns?: readonly string[]) =>
  Effect.flatMap(Subjects, s => s.events(cursor, columns));
export const readCheckoutBase = Effect.flatMap(Subjects, s => s.base);
