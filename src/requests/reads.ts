import { Context, Effect, Layer, Record, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { makeHandler, type RequestHost } from '../define.ts';
import { makeDispatch, makeRouteKey, type Handlers } from '../dispatch.ts';
import { Event, Issue, makeSubject, PositiveInt, type Subject } from '../event.ts';
import { getSha } from '../hash.ts';
import { type Binding, type PluginRequest, readRequest, runRequest } from '../requests.ts';
import { TrackerError } from '../types.ts';

const { TaggedError: makeErrorClass } = Schema;
export class ReadRefused extends makeErrorClass<ReadRefused>()('ReadRefused', {
  reason: Schema.String,
  status: Schema.optionalKey(Schema.Int),
}) {
  override get message() {
    return this.reason;
  }
}

const ReadSubject = Rpc.make('subject.read', {
  success: Schema.Struct({ ...Issue.fields, events: Schema.mutable(Schema.Array(Event)) }),
  error: ReadRefused,
});

const FindSubjects = Rpc.make('subjects.find', {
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

const ReadEvents = Rpc.make('subjects.events', {
  payload: { cursor: Schema.String, columns: Schema.optionalKey(Schema.Array(Schema.String)) },
  success: Schema.mutable(Schema.Array(Event)),
  error: ReadRefused,
});

const ReadBase = Rpc.make('checkout.base', { success: Schema.String, error: ReadRefused });

const reads = { read: ReadSubject, find: FindSubjects, events: ReadEvents, base: ReadBase };
export const routed: ReadonlySet<string> = new Set(Record.values(reads).map(request => request._tag));
export type SubjectFilter = Rpc.Payload<typeof FindSubjects>;

type Read<P, R> = (payload: P, host: RequestHost) => Effect.Effect<Rpc.Success<R>, TrackerError>;
type Handled = ReturnType<typeof makeHandler>;

export const joinHandlers = (...parts: readonly Handled[]): Handled => ({
  hooks: Object.assign({}, ...parts.map(part => part.hooks)),
  handles: Object.assign({}, ...parts.map(part => part.handles)),
});

const toTrackerError = (e: unknown) =>
  e instanceof TrackerError ? e : new TrackerError({ message: e instanceof Error ? e.message : String(e) });

const runRead = <A>(read: () => Effect.Effect<A, TrackerError>) =>
  Effect.runPromise(
    Effect.try({ try: read, catch: toTrackerError }).pipe(
      Effect.flatten,
      Effect.mapError(e => new ReadRefused({ reason: e.message, ...(e.status !== undefined && { status: e.status }) }))
    )
  );

export const makeReadHandlers = (handlers: {
  read: Read<Subject, typeof ReadSubject>;
  find: Read<SubjectFilter, typeof FindSubjects>;
  events: Read<Rpc.Payload<typeof ReadEvents>, typeof ReadEvents>;
  base: Read<void, typeof ReadBase>;
}) =>
  joinHandlers(
    makeHandler(ReadSubject, (_, host) =>
      runRead(() =>
        host.subject
          ? handlers.read(host.subject, host)
          : Effect.fail(new TrackerError({ message: `${ReadSubject._tag} needs a subject` }))
      )
    ),
    makeHandler(FindSubjects, (filter, host) => runRead(() => handlers.find(filter, host))),
    makeHandler(ReadEvents, (payload, host) => runRead(() => handlers.events(payload, host))),
    makeHandler(ReadBase, (_, host) => runRead(() => handlers.base(undefined, host)))
  );

export class Subjects extends Context.Service<
  Subjects,
  {
    plugin: string;
    send: <R extends PluginRequest>(
      request: R,
      subject: Subject | undefined,
      payload: Rpc.Payload<R>
    ) => Effect.Effect<Rpc.Success<R>, TrackerError>;
    need: (request: string, subject: Subject | undefined, payload: unknown) => Effect.Effect<unknown, TrackerError>;
  }
>()('agentgraph/Subjects') {}

type ReadHost = Omit<RequestHost, 'handled' | 'need' | keyof Binding>;

export const makeSubjectsLayer = <H>(
  { handlers, contexts }: {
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
  const send = (request: PluginRequest, subject: Subject | undefined, payload: unknown) => {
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
        ),
      catch: e =>
        e instanceof ReadRefused
          ? new TrackerError({ message: e.reason, ...(e.status !== undefined && { status: e.status }) })
          : toTrackerError(e),
    });
  };
  const need = (name: string, subject: Subject | undefined, payload: unknown) => {
    const request = Record.values(reads).find(read => read._tag === name);
    return request
      ? send(request, subject, payload)
      : Effect.fail(new TrackerError({ message: `${name} is not open to tools` }));
  };
  return Layer.succeed(Subjects, Subjects.of({ plugin, send: send as Subjects['Service']['send'], need }));
};

const sendRead = <K extends keyof typeof reads>(key: K, payload: Rpc.Payload<(typeof reads)[K]>, n?: Subject | number) =>
  Effect.flatMap(Subjects, s =>
    s.send(reads[key], typeof n === 'number' ? makeSubject(s, n) : n, payload)
  );

export const readSubject = (subject: Subject | number) => sendRead('read', undefined, subject);
export const findSubjects = (filter: SubjectFilter = {}) => sendRead('find', filter);
export const readSubjectEvents = (cursor: string, columns?: readonly string[]) =>
  sendRead('events', { cursor, ...(columns && { columns }) });
export const readCheckoutBase = sendRead('base', undefined);
