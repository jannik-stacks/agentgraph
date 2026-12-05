import { existsSync } from 'node:fs';
import { Effect, Record, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { makeHandler, type RequestHost } from '../define.ts';
import { Event, type Issue, type Subject } from '../event.ts';
import {
  FindSubjects,
  FindWrite,
  makeTrackerError,
  ReadBase,
  ReadCheckoutToken,
  ReadSubject,
  ReadTracker,
  RestoreRuns,
  SubjectClose,
  type SubjectFilter,
  WriteSubject,
} from '../subjects.ts';
import { TrackerError } from '../types.ts';
import { PullExport, PullMerge, PullRead, PullReview } from './pulls.ts';
import { ReadStatus, SetHeader, SetStatus } from './status.ts';
import type { Binding } from '../requests.ts';

export const ReadEvents = Rpc.make('subjects.events', {
  payload: {
    cursor: Schema.String,
    on: Schema.optionalKey(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))),
  },
  success: Schema.mutable(Schema.Array(Event)),
  error: TrackerError,
});

export const ReadTrackerNotes = Rpc.make('tracker.notes', {
  success: Schema.Array(Schema.String),
  error: TrackerError,
});

export type SubjectBinding = Pick<Binding, 'operation'> & { subject: Subject };

const scoped = {
  read: ReadSubject,
  write: WriteSubject,
  findWrite: FindWrite,
  setStatus: SetStatus,
  setHeader: SetHeader,
  status: ReadStatus,
  readPull: PullRead,
  reviewPull: PullReview,
  mergePull: PullMerge,
  exportPull: PullExport,
  close: SubjectClose,
};
const open = {
  find: FindSubjects,
  events: ReadEvents,
  base: ReadBase,
  token: ReadCheckoutToken,
  tracker: ReadTracker,
  notes: ReadTrackerNotes,
  restore: RestoreRuns,
};

type Handlers<T, H> = {
  [K in keyof T]?: T[K] extends infer R extends Rpc.AnyWithProps
    ? (payload: Rpc.Payload<R>, host: H) => Effect.Effect<Rpc.Success<R>, TrackerError>
    : never;
};

const refuseHiddenCheckout = ({ checkout }: Rpc.Payload<typeof WriteSubject>) => {
  const hidden = checkout ? [checkout.dir, checkout.git.GIT_DIR].filter(path => !existsSync(path)) : [];
  return hidden.length
    ? new TrackerError({
        message: `this plugin cannot see ${hidden.join(', ')}; list the instance data folder, which holds cache/work, cache/index and mirror.git, under its container volumes at the same path`,
      })
    : undefined;
};

export const makeSubjectHandlers = (
  handlers: Handlers<typeof scoped, RequestHost & { subject: Subject }> & Handlers<typeof open, RequestHost>
) =>
  Object.assign(
    {},
    ...Record.collect({ ...scoped, ...open }, (name, request) => {
      const handle = handlers[name] as
        | ((payload: unknown, host: RequestHost) => Effect.Effect<unknown, TrackerError>)
        | undefined;
      if (!handle) return {};
      return makeHandler(
        request as Rpc.AnyWithProps,
        (payload, host) =>
          Effect.runPromise(
            Effect.try({
              try: () =>
                Object.hasOwn(scoped, name) && !host.subject
                  ? Effect.fail(new TrackerError({ message: `${request._tag} needs a subject` }))
                  : ((name === 'write'
                      ? refuseHiddenCheckout(payload as Rpc.Payload<typeof WriteSubject>)
                      : undefined) ??
                    (name === 'find'
                      ? Effect.map(handle(payload, host) as Effect.Effect<Issue[], TrackerError>, found =>
                          found
                            .filter(makeIssueFilter(payload as SubjectFilter))
                            .slice(0, (payload as SubjectFilter).limit)
                        )
                      : handle(payload, host))),
              catch: makeTrackerError,
            }).pipe(Effect.flatten)
          ) as never
      );
    })
  ) as Record<string, { digest: string; hook: (payload: unknown, host: RequestHost) => Promise<unknown> }>;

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

export const isBotLogin = (login: string) => login.endsWith('[bot]');

export const formatWithheldNote = (author: string, what = 'comment', why = 'not a collaborator') =>
  `(${what} by @${author} withheld: ${why})`;
