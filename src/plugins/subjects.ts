import { existsSync } from 'node:fs';
import { Effect, Record } from 'effect';
import type { Rpc } from 'effect/rpc';
import { makeHandler, type RequestHost } from '../define.ts';
import { type Applied, type Issue, makeSubject, readIssueNumber, type Subject } from '../event.ts';
import { getSha } from '../hash.ts';
import type { IssueProposal, Proposal } from '../proposal.ts';
import {
  FindSubjects,
  FindWrite,
  makeTrackerError,
  ReadBase,
  ReadCheckoutToken,
  ReadEvents,
  ReadSubject,
  ReadTracker,
  RestoreRuns,
  SetHeader,
  SetStatus,
  SubjectClose,
  type SubjectFilter,
  SubjectReadData,
  SubjectWriteData,
  WriteIssues,
  WriteSubject,
} from '../subjects.ts';
import { TrackerError } from '../types.ts';
import { PullExport, PullMerge, PullRead, PullReview } from './pulls.ts';
import type { Binding } from '../requests.ts';
import { formatParagraphs } from '../workflow.ts';

export type SubjectBinding = Pick<Binding, 'operation'> & { subject: Subject };

const scoped = {
  read: ReadSubject,
  write: WriteSubject,
  writeIssues: WriteIssues,
  findWrite: FindWrite,
  setStatus: SetStatus,
  setHeader: SetHeader,
  readPull: PullRead,
  reviewPull: PullReview,
  mergePull: PullMerge,
  exportPull: PullExport,
  close: SubjectClose,
  readData: SubjectReadData,
  writeData: SubjectWriteData,
};
const open = {
  find: FindSubjects,
  events: ReadEvents,
  base: ReadBase,
  token: ReadCheckoutToken,
  tracker: ReadTracker,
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

type SubjectHandlers = Handlers<typeof scoped, RequestHost & { subject: Subject }> & Handlers<typeof open, RequestHost>;

const isPart = (p: IssueProposal): p is Extract<IssueProposal, { relation: 'part' }> => p.relation === 'part';

const deepest = 3;

const makeIssueWriter =
  ({
    read,
    find,
    write,
    findWrite,
  }: Required<Pick<SubjectHandlers, 'read' | 'find' | 'write'>> & Pick<SubjectHandlers, 'findWrite'>) =>
  ({ proposals, link }: Rpc.Payload<typeof WriteIssues>, host: RequestHost & { subject: Subject }) =>
    Effect.gen(function* () {
      const n = readIssueNumber(host.subject);
      const on = (k: number, operation = host.operation) => ({
        ...host,
        subject: makeSubject(host.subject, k),
        operation,
      });
      const findDepth = (k: number, above = 0): Effect.Effect<number, TrackerError> =>
        Effect.flatMap(read(undefined, on(k)), t =>
          t.parent === undefined || above >= deepest ? Effect.succeed(above) : findDepth(t.parent, above + 1)
        );
      const findPosted = (k: number, proposal: Proposal, operation: string) =>
        findWrite ? findWrite({ proposal }, on(k, operation)) : Effect.succeed(undefined);
      const post = (k: number, proposal: Proposal, operation: string) =>
        Effect.flatMap(findPosted(k, proposal, operation), found =>
          found
            ? Effect.succeed(found)
            : write({ proposal, ...(link && { link: { ...link, operation } }) }, on(k, operation))
        );
      const issue = yield* read(undefined, host);
      const depth = yield* findDepth(n);
      const open = new Map(
        (yield* find({ state: 'open' }, host))
          .filter(makeIssueFilter({ state: 'open' }))
          .map(t => [t.title.trim().toLowerCase(), t.number])
      );
      const keys = proposals.map((p, i) => getSha(JSON.stringify([host.operation, `file:${i}`, p])));
      const findSame = (p: IssueProposal) => (isPart(p) ? undefined : open.get(p.title.trim().toLowerCase()));
      const links = (p: IssueProposal, numbers: number[]) =>
        isPart(p)
          ? [
              ...(p.stacks_on === undefined ? [] : [`Stacks on #${numbers[p.stacks_on - 1]}`]),
              ...(p.depends_on ?? []).map(k => `Depends on #${numbers[k - 1]}`),
            ].join('\n')
          : `Found while working on #${n}`;
      const cached = yield* Effect.forEach(proposals, (p, i) =>
        Effect.flatMap(findPosted(n, { kind: 'issue', title: p.title, body: p.body }, keys[i]!), found => {
          const same = findSame(p);
          return found || same === undefined
            ? Effect.succeed(found && { applied: found, number: Number(found.id) })
            : Effect.map(
                findPosted(same, { kind: 'comment', body: p.body }, keys[i]!),
                posted => posted && { applied: posted, number: same }
              );
        })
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
      const refused = proposals.flatMap((p, i): Applied[] => {
        const reason = refusal(p, i);
        return reason === undefined ? [] : [{ proposal: p, ok: false, reason }];
      });
      if (refused.length > 0) return { applied: refused, start: [] };

      const applied: Applied[] = [];
      const numbers: number[] = [];
      for (const [i, p] of proposals.entries()) {
        const before = cached[i];
        if (before) {
          applied.push(before.applied);
          numbers.push(before.number);
          continue;
        }
        const same = findSame(p);
        if (same !== undefined) {
          const comment: Proposal = { kind: 'comment', body: [p.body, links(p, numbers)].join('\n\n') };
          applied.push(yield* post(same, comment, keys[i]!));
          numbers.push(same);
          continue;
        }
        const filed: Proposal = {
          kind: 'issue',
          title: p.title,
          body: formatParagraphs([p.body, links(p, numbers)]),
          ...(isPart(p) ? { parent: n, labels: [`size/${p.size}`] } : { labels: [p.relation] }),
        };
        const a = yield* post(n, filed, keys[i]!);
        applied.push(a);
        if (!a.ok) break;
        numbers.push(Number(a.id));
      }
      const parts = numbers.filter((_, i) => isPart(proposals[i]!));
      if (parts.length === 0) return { applied, start: [] };
      const summary = `Split into:\n\n${parts.map(k => `- [ ] #${k}`).join('\n')}`;
      applied.push(
        yield* post(n, { kind: 'comment', body: summary }, getSha(JSON.stringify([host.operation, 'file-summary'])))
      );
      const big = (k: number, i: number) => {
        const p = proposals[i]!;
        return isPart(p) && p.size === 'XL' && depth + 1 < deepest ? [k] : [];
      };
      return { applied, start: numbers.flatMap(big) };
    });

export const makeSubjectHandlers = (given: SubjectHandlers) => {
  const { read, find, write } = given;
  const handlers: SubjectHandlers = {
    ...(read && find && write && { writeIssues: makeIssueWriter({ ...given, read, find, write }) }),
    ...given,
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

export const formatWithheldNote = (author: string, what = 'comment', why = 'not a collaborator') =>
  `(${what} by @${author} withheld: ${why})`;
