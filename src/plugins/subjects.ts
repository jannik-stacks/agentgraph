import { existsSync } from 'node:fs';
import { Effect, Record, Result, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { makeHandler, type RequestHost } from '../define.ts';
import { type Applied, type Issue, makeSubject, type Subject } from '../event.ts';
import type { Proposal } from '../proposal.ts';
import {
  FindSubjects,
  FindWrite,
  makeTrackerError,
  ReadBase,
  ReadCheckoutToken,
  ReadSubject,
  ReadTracker,
  SettleSubject,
  SubjectClose,
  type SubjectFilter,
  WriteSubject,
  TrackerError,
} from '../subjects.ts';
import { PullExport, PullMerge, PullRead, PullReview } from './pulls.ts';
import { ReadStatus, SetHeader, SetStatus } from './status.ts';
import type { Binding } from '../requests.ts';
import { pickCommentPlaces } from './posts.ts';
import { ReadEvents } from './requests.ts';
import type { PushReceipt } from '../types.ts';

export const ReadTrackerNotes = Rpc.make('tracker.notes', {
  success: Schema.Array(Schema.String),
  error: TrackerError,
});

export type SubjectBinding = Pick<Binding, 'operation'> & { subject: Subject };

const scoped = {
  read: ReadSubject,
  write: WriteSubject,
  findWrite: FindWrite,
  settle: SettleSubject,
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

type SubjectHost = RequestHost & { subject: Subject };
type SubjectHandlers = Handlers<typeof scoped, SubjectHost>;
type WriteHandler = NonNullable<SubjectHandlers['write']>;

const unpushed = 'The push with this reply failed, so its changes are not on the pull request yet.';

export const whyUnsettled = (p: Proposal, pushed?: typeof PushReceipt.Type) => {
  if (pushed?.ok === false)
    return p.kind === 'comment' && p.under !== undefined ? undefined : 'push failed; not applied';
  if (p.kind === 'pull_request' && (!pushed?.published || pushed.branch !== p.branch))
    return `no published push of ${p.branch} to open a pull request from`;
  return undefined;
};

const settleWrites =
  (write: WriteHandler) =>
  ({ writes, link, replyTo, to, aside, pushed }: Rpc.Payload<typeof SettleSubject>, host: SubjectHost) =>
    Effect.gen(function* () {
      const placed = pickCommentPlaces(
        { subject: host.subject, ...(replyTo && { replyTo }) },
        writes.map(w => w.proposal),
        to,
        aside
      );
      const applied: Applied[] = [];
      for (const [i, [issue, p]] of placed.entries()) {
        const { operation, applied: landed } = writes[i]!;
        if (landed) {
          applied.push(landed);
          continue;
        }
        const reason = whyUnsettled(p, pushed);
        if (reason) {
          applied.push({ proposal: p, ok: false, reason, issue });
          continue;
        }
        const proposal = pushed?.ok === false && p.kind === 'comment' ? { ...p, body: `${p.body}\n\n${unpushed}` } : p;
        const subject = makeSubject(host.subject, issue);
        const written = yield* Effect.suspend(() =>
          write({ proposal, link: { ...link, operation } }, { ...host, subject, operation })
        ).pipe(
          Effect.catchDefect(e => Effect.fail(makeTrackerError(e))),
          Effect.result
        );
        if (Result.isFailure(written)) return { applied, error: written.failure };
        const { checkout: _checkout, ...done } = written.success;
        applied.push({ ...done, issue });
      }
      return { applied };
    });

const findWriteFirst =
  (write: WriteHandler, find: NonNullable<SubjectHandlers['findWrite']>) =>
  (payload: Rpc.Payload<typeof WriteSubject>, host: SubjectHost) =>
    payload.link?.operation
      ? Effect.flatMap(find({ proposal: payload.proposal }, host), found =>
          found ? Effect.succeed(found) : write(payload, host)
        )
      : write(payload, host);

export const makeSubjectHandlers = (given: Omit<SubjectHandlers, 'settle'> & Handlers<typeof open, RequestHost>) => {
  const write = given.write && given.findWrite ? findWriteFirst(given.write, given.findWrite) : given.write;
  const handlers = { ...given, ...(write && { write, settle: settleWrites(write) }) };
  return Object.assign(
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
};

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
