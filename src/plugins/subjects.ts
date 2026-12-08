import { scoped, open, type FindWrite } from './subjects/catalog.ts';
import { existsSync } from 'node:fs';
import { Effect, Record, Result, Schema } from 'effect';
import { type Rpc } from 'effect/rpc';
import { makeHandler, type RequestHost } from '../define.ts';
import { type Applied, makeSubject, readIssueNumber, type RunLink, type Subject } from '../event.ts';
import { type Issue, isAddable } from './events.ts';
import { getSha } from '../hash.ts';
import { IssueProposal, Proposal, Refuse } from './proposal.ts';
import {
  makeTrackerError,
  type ReadBase,
  type ReadContext,
  type SaySubject,
  type SettleSubject,
  type SubjectFilter,
  type WriteSubject,
  TrackerError,
} from '../subjects.ts';
import { findNewestBranch, type PullRead } from './pulls.ts';
import type { Binding } from '../requests.ts';
import { type ReadSubjectView } from './subjects/requests.ts';
import { pickCallOwner } from './place/owner.ts';
import { pickStart } from './start/label.ts';
import { readReplyTarget } from './replies.ts';
import { takeThreadDelivery, writeThreadAttempt } from './thread-ledger.ts';
import type { PushReceipt } from '../record.ts';
import { formatParagraphs } from '../workflow.ts';
import { formatSubjectContext } from './context.ts';
import { pickCheckout } from './checkout.ts';

export type SubjectBinding = Pick<Binding, 'operation'> & { subject: Subject };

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
type SubjectHandlers = Handlers<
  typeof scoped & { findWrite: typeof FindWrite; readPull: typeof PullRead },
  SubjectHost
>;
export type ProposalWrite = Omit<Rpc.Payload<typeof WriteSubject>, 'proposal'> & { proposal: Proposal };
type WriteHandler = (
  payload: ProposalWrite,
  host: SubjectHost
) => Effect.Effect<Rpc.Success<typeof WriteSubject>, TrackerError>;

const decodeDraft =
  <S extends Schema.Constraint>(schema: S) =>
  (draft: Rpc.Payload<typeof WriteSubject>['proposal']) =>
    Schema.decodeUnknownEffect(schema, { onExcessProperty: 'error' })(draft).pipe(
      Effect.mapError(
        e => new TrackerError({ message: `${draft.kind} is not a proposal this tracker writes: ${e.message}` })
      )
    );

const unpushed = 'The push with this reply failed, so its changes are not on the pull request yet.';

export const whyUnsettled = (p: Proposal, pushed?: typeof PushReceipt.Type) => {
  if (pushed?.ok === false)
    return p.kind === 'comment' && p.under !== undefined ? undefined : 'push failed; not applied';
  if (p.kind === 'pull_request' && (!pushed?.published || pushed.branch !== p.branch))
    return `no published push of ${p.branch} to open a pull request from`;
  return undefined;
};

export const deepest = 3;

const isPart = (p: IssueProposal): p is Extract<IssueProposal, { relation: 'part' }> => p.relation === 'part';
const isFiling = (p: Proposal | IssueProposal): p is IssueProposal => 'relation' in p;

type Settled = { applied: Applied[]; start: { issue: number; operation: string }[]; error?: TrackerError };

const fileIssues =
  ({
    read,
    find,
    findWrite,
    write,
  }: Required<Pick<TrackerHandlers, 'read' | 'find'>> & Pick<TrackerHandlers, 'findWrite'> & { write: WriteHandler }) =>
  (
    writes: readonly { proposal: IssueProposal; operation: string }[],
    traced: readonly Applied[],
    link: RunLink,
    host: SubjectHost
  ): Effect.Effect<Settled, TrackerError> =>
    Effect.gen(function* () {
      const n = Number(host.subject.id);
      const on = (k: number, operation = host.operation) => ({
        ...host,
        subject: makeSubject(host.subject, k),
        operation,
      });
      const findDepth = (k: number, above: number): Effect.Effect<number, TrackerError> =>
        Effect.flatMap(read(undefined, on(k)), t =>
          t.parent === undefined || above >= deepest ? Effect.succeed(above) : findDepth(t.parent, above + 1)
        );
      const issue = yield* read(undefined, host);
      const depth = issue.parent === undefined ? 0 : yield* findDepth(issue.parent, 1);
      const listed = (yield* find({ state: 'open' }, host)).filter(t => t.state === 'open');
      const open = new Set(listed.map(t => t.title.trim().toLowerCase()));
      const landed = new Map(traced.flatMap(a => (a.ok && a.operation ? [[a.operation, a] as const] : [])));
      const cached = yield* Effect.forEach(writes, ({ proposal: p, operation }) =>
        landed.has(operation) || !findWrite
          ? Effect.succeed(landed.get(operation))
          : findWrite({ proposal: { kind: 'issue', title: p.title, body: p.body } }, on(n, operation))
      );
      const refusal = (p: IssueProposal, i: number) => {
        if (issue.withheld) return `#${n} is withheld text from an outsider`;
        if (isPart(p) && open.has(p.title.trim().toLowerCase()) && !cached[i])
          return `${p.title}: an open issue has this title`;
        if (!/^## Done when[ \t]*\r?$/im.test(p.body))
          return `${p.title}: say when it is done under a "## Done when" heading`;
        if (!isPart(p)) return;
        if (depth >= deepest) return `#${n} sits ${depth} issues deep; split it by hand`;
        const named = [...(p.stacks_on === undefined ? [] : [p.stacks_on]), ...(p.depends_on ?? [])];
        if (named.some(k => k < 1 || k > i))
          return `${p.title}: stacks_on and depends_on name an earlier issue here by position`;
        return undefined;
      };
      const refused = writes.flatMap(({ proposal }, i): Applied[] => {
        const reason = refusal(proposal, i);
        return reason === undefined ? [] : [{ proposal, ok: false, reason }];
      });
      if (refused.length > 0) return { applied: refused, start: [] };

      const post = (k: number, proposal: Proposal, operation: string) =>
        Effect.map(
          Effect.result(write({ proposal, link: { ...link, operation } }, on(k, operation))),
          Result.map(({ checkout: _checkout, ...done }): Applied => ({ ...done, operation, issue: k }))
        );
      const applied: Applied[] = [];
      const numbers: number[] = [];
      for (const [i, { proposal: p, operation }] of writes.entries()) {
        const found = cached[i];
        if (found) {
          applied.push({ issue: n, ...found, operation });
          numbers.push(found.proposal.kind === 'issue' ? Number(found.id) : found.issue!);
          continue;
        }
        const links = isPart(p)
          ? [
              ...(p.stacks_on === undefined ? [] : [`Stacks on #${numbers[p.stacks_on - 1]}`]),
              ...(p.depends_on ?? []).map(k => `Depends on #${numbers[k - 1]}`),
            ].join('\n')
          : `Found while working on #${n}`;
        const same = isPart(p)
          ? undefined
          : listed.find(
              t => t.title.trim().toLowerCase() === p.title.trim().toLowerCase() && isAddable(t, p.relation, n)
            )?.number;
        const written = yield* same === undefined
          ? post(
              n,
              {
                kind: 'issue',
                title: p.title,
                body: formatParagraphs([p.body, links]),
                ...(isPart(p) ? { parent: n, labels: [`size/${p.size}`] } : { labels: [p.relation] }),
              },
              operation
            )
          : post(same, { kind: 'comment', body: [p.body, links].join('\n\n') }, operation);
        if (Result.isFailure(written)) return { applied, start: [], error: written.failure };
        applied.push(written.success);
        if (same !== undefined) numbers.push(same);
        else if (!written.success.ok) break;
        else numbers.push(Number(written.success.id));
      }
      const parts = numbers.filter((_, i) => isPart(writes[i]!.proposal));
      if (parts.length === 0) return { applied, start: [] };
      const operation = `${writes[0]!.operation}-${getSha(JSON.stringify(parts), 16)}`;
      const summary = landed.has(operation)
        ? Result.succeed(landed.get(operation)!)
        : yield* post(
            n,
            { kind: 'comment', body: `Split into:\n\n${parts.map(k => `- [ ] #${k}`).join('\n')}` },
            operation
          );
      if (Result.isFailure(summary)) return { applied, start: [], error: summary.failure };
      applied.push(summary.success);
      const start = numbers.flatMap((issue, i) => {
        const { proposal: p, operation } = writes[i]!;
        return isPart(p) && p.size === 'XL' && depth + 1 < deepest ? [{ issue, operation }] : [];
      });
      return { applied, start };
    });

const settleWrites =
  (write: WriteHandler, file?: ReturnType<typeof fileIssues>) =>
  ({ writes, replies = [], traced, link, aside, pushed }: Rpc.Payload<typeof SettleSubject>, host: SubjectHost) =>
    Effect.gen(function* () {
      const decoded = yield* Effect.result(
        Effect.forEach(writes, w => decodeDraft(Schema.Union([IssueProposal, Proposal]))(w.proposal))
      );
      if (Result.isFailure(decoded)) return { applied: [], start: [], error: decoded.failure };
      const all = writes.map((w, i) => ({ ...w, proposal: decoded.success[i]! }));
      const applied: Applied[] = [];
      const post = (
        items: readonly (Pick<(typeof all)[number], 'operation' | 'on' | 'answers'> & { proposal: Proposal })[]
      ) =>
        Effect.gen(function* () {
          const n = Number(host.subject.id);
          const placed = items.map(({ proposal: p, on }): [number, Proposal] => {
            if (p.kind !== 'comment' || !on) return [on?.issue ?? n, p];
            const { under: _under, ...reply } = p;
            return [on.issue, on.under === undefined || on.under === null ? reply : { ...reply, under: on.under }];
          });
          for (const [i, [issue, p]] of placed.entries()) {
            const { operation } = items[i]!;
            const send = Effect.gen(function* () {
              if (p.kind === 'comment' && items[i]!.answers)
                yield* Effect.tryPromise({
                  try: () =>
                    writeThreadAttempt(host.files.dir, link.run, {
                      issue,
                      operation,
                      ...(p.under && { under: p.under }),
                    }),
                  catch: makeTrackerError,
                });
              const landed = traced.find(a => a.operation === operation);
              if (landed) {
                applied.push(landed);
                return undefined;
              }
              const reason = items[i]!.on?.under === null ? 'reply target is missing' : whyUnsettled(p, pushed);
              if (reason) {
                applied.push({ proposal: p, ok: false, reason, issue, operation });
                return undefined;
              }
              const proposal =
                pushed?.ok === false && p.kind === 'comment' ? { ...p, body: `${p.body}\n\n${unpushed}` } : p;
              const subject = makeSubject(host.subject, issue);
              const written = yield* Effect.result(
                write({ proposal, link: { ...link, operation } }, { ...host, subject, operation })
              );
              if (Result.isFailure(written)) return written.failure;
              const { checkout: _checkout, ...done } = written.success;
              applied.push({ ...done, issue, operation });
              return undefined;
            });
            const guarded =
              p.kind === 'comment' && items[i]!.answers
                ? Effect.acquireUseRelease(
                    Effect.tryPromise({
                      try: () => takeThreadDelivery(host.files.dir, link.run),
                      catch: makeTrackerError,
                    }),
                    () => send,
                    release => Effect.sync(release)
                  )
                : send;
            const failure = yield* guarded;
            if (failure) return failure;
          }
          return undefined;
        });
      const plain = all.flatMap(w =>
        isFiling(w.proposal) || (aside && w.proposal.kind === 'comment') ? [] : [{ ...w, proposal: w.proposal }]
      );
      const failed = yield* post(plain);
      if (failed) return { applied, start: [], error: failed };
      const filings = all.flatMap(w => (isFiling(w.proposal) ? [{ ...w, proposal: w.proposal }] : []));
      const n = Number(host.subject.id);
      const filed: Settled =
        filings.length === 0
          ? { applied: [], start: [] }
          : pushed?.ok === false
            ? {
                applied: filings.map(({ proposal, operation }) => ({
                  proposal,
                  ok: false,
                  reason: 'push failed; not applied',
                  issue: n,
                  operation,
                })),
                start: [],
              }
            : file
              ? yield* file(filings, traced, link, host).pipe(
                  Effect.catchDefect(e => Effect.fail(makeTrackerError(e))),
                  Effect.catch(error => Effect.succeed({ applied: [], start: [], error }))
                )
              : { applied: [], start: [], error: new TrackerError({ message: 'this tracker files no issues' }) };
      applied.push(...filed.applied);
      if (filed.error || !aside || filed.applied.some(a => !a.ok)) return { ...filed, applied };
      const formatLink = (a: Applied) => `#${a.proposal.kind === 'issue' ? a.id : a.issue}`;
      const folded = replies.map(({ answers, operation, on }) => ({
        operation,
        ...(answers && { answers }),
        ...(on && { on }),
        proposal: {
          kind: 'comment' as const,
          body: [
            ...all.flatMap(w => (w.answers === answers && w.proposal.kind === 'comment' ? [w.proposal.body] : [])),
            ...filed.applied.flatMap((a, i) => (filings[i]?.answers === answers ? [formatLink(a)] : [])),
          ].join('\n\n'),
        },
      }));
      const missed = yield* post(folded);
      return { applied, start: filed.start, ...(missed && { error: missed }) };
    });

const findWriteFirst =
  (write: WriteHandler, find: NonNullable<SubjectHandlers['findWrite']>) =>
  (payload: ProposalWrite, host: SubjectHost) =>
    payload.link?.operation
      ? Effect.flatMap(find({ proposal: payload.proposal }, host), found =>
          found ? Effect.succeed(found) : write(payload, host)
        )
      : write(payload, host);

const catchWrite =
  (write: WriteHandler): WriteHandler =>
  (payload, host) =>
    Effect.suspend(() => write(payload, host)).pipe(Effect.catchDefect(e => Effect.fail(makeTrackerError(e))));

type TrackerHandlers = Omit<SubjectHandlers, 'settle' | 'say' | 'write' | 'base' | 'view' | 'place' | 'start'> & {
  write?: WriteHandler;
  base?: (payload: undefined, host: RequestHost) => Effect.Effect<string, TrackerError>;
} & Handlers<typeof open, RequestHost>;

const sayLocally =
  (write: WriteHandler, tracker: NonNullable<TrackerHandlers['tracker']>) =>
  ({ text }: Rpc.Payload<typeof SaySubject>, host: SubjectHost) =>
    Effect.flatMap(tracker(undefined, host), ({ local }) =>
      local
        ? write({ proposal: { kind: 'comment', body: text } }, host).pipe(
            Effect.filterOrFail(
              applied => applied.ok,
              applied => new TrackerError({ message: applied.reason ?? 'comment was refused' })
            ),
            Effect.asVoid
          )
        : Effect.fail(new TrackerError({ message: 'comment on the tracker; this host does not post there' }))
    );

export const makeSubjectHandlers = (given: TrackerHandlers) => {
  const write = given.write && given.findWrite ? findWriteFirst(given.write, given.findWrite) : given.write;
  const caught = write && catchWrite(write);
  const { read, find, tracker, base, readPull } = given;
  const readOn = (host: SubjectHost) => (n: number) =>
    read
      ? Effect.suspend(() => read(undefined, { ...host, subject: makeSubject(host.subject, n) })).pipe(
          Effect.catchDefect(e => Effect.fail(makeTrackerError(e)))
        )
      : Effect.fail(new TrackerError({ message: 'this tracker cannot read subjects' }));
  const handlers = {
    ...given,
    base: (payload: Rpc.Payload<typeof ReadBase>, host: SubjectHost) =>
      pickCheckout(payload, host.subject.id, {
        find: branch =>
          find
            ? find({ branch }, host)
            : Effect.fail(new TrackerError({ message: 'this tracker cannot find subjects' })),
        base: Effect.suspend(() =>
          base
            ? base(undefined, host)
            : Effect.fail(new TrackerError({ message: 'this tracker has no default branch' }))
        ),
      }),
    view:
      read &&
      (({ runs }: Rpc.Payload<typeof ReadSubjectView>, host: SubjectHost) =>
        Effect.gen(function* () {
          const branch = findNewestBranch(runs);
          const pull = readPull ? yield* readPull(branch === undefined ? {} : { branch }, host) : undefined;
          const n = readIssueNumber(host.subject);
          return yield* Effect.forEach([...new Set([n, pull?.number ?? n])], k =>
            Effect.map(readOn(host)(k), t => ({ ...t, diff: k === pull?.number ? pull.diff : '' }))
          );
        })),
    place: pickCallOwner,
    start: pickStart,
    context: (payload: Rpc.Payload<typeof ReadContext>, host: SubjectHost) =>
      Effect.succeed(formatSubjectContext(payload, host.subject.id)),
    ...(caught && {
      write: (payload: Rpc.Payload<typeof WriteSubject>, host: SubjectHost) =>
        Effect.gen(function* () {
          const proposal = yield* decodeDraft(Schema.Union([Refuse, Proposal]))(payload.proposal);
          const target =
            proposal.kind === 'refuse'
              ? yield* Effect.tryPromise({
                  try: () => readReplyTarget(host.files.dir, Number(host.subject.id), proposal.comment),
                  catch: makeTrackerError,
                })
              : {};
          if (target.under === null) return { proposal, ok: false, reason: 'reply target is missing' };
          const posted =
            proposal.kind === 'refuse'
              ? {
                  kind: 'comment' as const,
                  body: `agentgraph did not answer this: ${proposal.why}`,
                  ...(target.under !== undefined && { under: target.under }),
                }
              : proposal;
          return yield* caught({ ...payload, proposal: posted }, host);
        }),
      settle: settleWrites(caught, read && find && fileIssues({ ...given, read, find, write: caught })),
    }),
    ...(caught && tracker && { say: sayLocally(caught, tracker) }),
  };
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
