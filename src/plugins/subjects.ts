import { Effect } from 'effect';
import type { Rpc } from 'effect/rpc';
import { makeHandler, type RequestHost } from '../define.ts';
import type { Issue, Subject } from '../event.ts';
import {
  FindSubjects,
  ReadBase,
  ReadEvents,
  ReadRefused,
  ReadSubject,
  type SubjectFilter,
  makeTrackerError,
} from '../reads.ts';
import { TrackerError } from '../types.ts';

type Read<P, R> = (payload: P, host: RequestHost) => Effect.Effect<Rpc.Success<R>, TrackerError>;
type Handled = ReturnType<typeof makeHandler>;

export const mergeHandlers = (...parts: readonly Handled[]): Handled => ({
  hooks: Object.assign({}, ...parts.map(part => part.hooks)),
  handles: Object.assign({}, ...parts.map(part => part.handles)),
});

const runRead = <A>(read: () => Effect.Effect<A, TrackerError>) =>
  Effect.runPromise(
    Effect.try({ try: read, catch: makeTrackerError }).pipe(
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
  mergeHandlers(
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

export const parseIssueSearch = (
  query: string,
  { state = 'open', limit = 20 }: Pick<SubjectFilter, 'state' | 'limit'> = {}
) =>
  Effect.suspend(() => {
    const terms = (
      query.replace(/-?[\w-]+:(?:"[^"]*"|[^\s)]+)/g, ' ').match(/[\p{L}\p{N}_]+(?:[./-][\p{L}\p{N}_]+)*/gu) ?? []
    ).filter(term => !/^(AND|OR|NOT)$/i.test(term));
    if (!terms.length || query.length > 256)
      return Effect.fail(new TrackerError({ message: 'subjects.find needs a query of keywords up to 256 characters' }));
    return Effect.succeed({ terms, state, limit });
  });

export const makeIssueFilter =
  (filter: Omit<SubjectFilter, 'query' | 'limit'> = {}) =>
  (t: Issue) =>
    (filter.state === undefined || filter.state === 'all' || t.state === filter.state) &&
    (filter.parent === undefined || t.parent === filter.parent) &&
    (filter.branch === undefined || t.pull?.branch === filter.branch) &&
    (filter.labels ?? []).every(l => t.labels.includes(l));

export const parseIssueLinks = (t: Issue): Issue => {
  const lines = [...t.body.matchAll(/^[ \t]*(stacks|depends) on #(\d+)\.?[ \t]*$/gim)];
  const stacks = lines.find(([, how]) => how!.toLowerCase() === 'stacks')?.[2];
  const depends = lines.flatMap(([, how, n]) => (how!.toLowerCase() === 'depends' ? [Number(n)] : []));
  const dependsOn = [...new Set([...(t.dependsOn ?? []), ...depends])];
  return {
    ...t,
    ...(t.stacksOn === undefined && stacks !== undefined && { stacksOn: Number(stacks) }),
    ...(dependsOn.length > 0 && { dependsOn }),
  };
};

export const formatWithheldNote = (author: string, what = 'comment', why = 'not a collaborator') =>
  `(${what} by @${author} withheld: ${why})`;
