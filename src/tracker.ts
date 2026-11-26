import { type HookContext, type ToolContext } from './plugin.ts';
import { Context, Effect, type Layer } from 'effect';
import {
  issueStatuses,
  labelPrefix,
  findRequest,
  makeStudioRunUrl,
  formatRunMark,
  removeRunLink,
  type Applied,
  type Comment,
  type Issue,
  type IssueStatus,
  type RunLink,
} from './event.ts';
import type { Proposal } from './proposal.ts';
import { readGit } from './git.ts';
import { type Checkout, TrackerError, type InstanceHost } from './types.ts';
import type { Instance } from './settings.ts';

export const currentRunLinkRef = Context.Reference<RunLink | undefined>('agentgraph/currentRunLink', {
  defaultValue: () => undefined,
});

const makeStudioRunUrlAt = (studio: string, run: string, at: string) => `${makeStudioRunUrl(studio, run)}?at=${at}`;

const formatBodyWithRunLink = (body: string, mark: RunLink, at: string, studio = '') => {
  const fields = Object.entries({ ...mark, at })
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${v.replace(/[^\w.:-]/g, '')}`);
  const url = studio && mark.run ? makeStudioRunUrlAt(studio, mark.run, at) : undefined;
  return `${formatRunMark(removeRunLink(body), url)}\n<!-- agentgraph ${fields.join(' ')} -->`;
};

export const makePostableProposal = (p: Proposal, studio?: string) =>
  Effect.map(currentRunLinkRef, (mark): { posted: Proposal; at?: string } => {
    if (!('body' in p)) return { posted: p };
    if (!mark) return { posted: { ...p, body: removeRunLink(p.body) } };
    const at = new Date().toISOString();
    return { posted: { ...p, body: formatBodyWithRunLink(p.body, mark, at, studio) }, at };
  });

export const isPostedBy = (body: string, operation: string) => body.includes(` operation=${operation} `);

export class Tracker extends Context.Service<
  Tracker,
  InstanceHost['tracker'] & {
    base: Effect.Effect<string, TrackerError>;
    searchIssues: (
      ...args: Parameters<ToolContext['tracker']['searchIssues']>
    ) => Effect.Effect<Awaited<ReturnType<ToolContext['tracker']['searchIssues']>>, TrackerError>;
    apply: (number: number, proposal: Proposal, work?: Checkout) => Effect.Effect<Applied, TrackerError>;
    findPost: (
      number: number,
      proposal: Proposal,
      operation: string
    ) => Effect.Effect<Applied | undefined, TrackerError>;
    status?: (
      number: number,
      to: IssueStatus,
      names?: Partial<Record<IssueStatus, string>>
    ) => Effect.Effect<void, TrackerError>;
    writeStatusHeader?: (number: number, header: string) => Effect.Effect<void, TrackerError>;
    slug?: Effect.Effect<string, TrackerError>;
    writeField?: (
      ...args: Parameters<NonNullable<HookContext['tracker']['writeField']>>
    ) => Effect.Effect<void, TrackerError>;
    studio?: string;
  }
>()('agentgraph/Tracker') {}

export const makeStatusLabel = (
  to: IssueStatus,
  names: Partial<Record<IssueStatus, string>> = Object.fromEntries(issueStatuses.map(s => [s, `${labelPrefix}${s}`]))
): Proposal => ({
  kind: 'label',
  add: names[to] === undefined ? [] : [names[to]],
  remove: Object.values(names).filter(name => name !== names[to]),
});

export type TrackerSetup = {
  layer: (trust?: readonly string[]) => Layer.Layer<Tracker>;
  origin: { origin: string; mirror?: string; token?: Effect.Effect<string, TrackerError> };
  debounce?: boolean;
  writeAs?: (as: string | undefined, trust?: readonly string[]) => Layer.Layer<Tracker>;
  waitForEdit?: (signal: AbortSignal) => Promise<void>;
  ensureBase?: (i: Instance) => Promise<string | undefined>;
  readPull?: (data: string, issue: number) => Promise<{ number: number; diff: string } | undefined>;
  writePullEvent?: (
    i: Instance,
    issue: number,
    event: { kind: 'approved' | 'changes_requested' | 'comment'; comment: Pick<Comment, 'body' | 'path' | 'line'> }
  ) => Promise<void>;
  merge?: (i: Instance, issue: number) => Promise<Pick<NonNullable<Issue['pull']>, 'base' | 'head'>>;
  close?: (i: Instance, issue: number) => Promise<number[]>;
  export?: (
    i: Instance,
    issue: number,
    to?: { as?: string; patch?: string; auto?: boolean }
  ) => Promise<{ ref: string; base: string; stat: string } | { why: string } | undefined>;
};

export const parseIssueSearch = (
  query: string,
  { state = 'open', limit = 20 }: NonNullable<Parameters<Tracker['Service']['searchIssues']>[1]> = {}
) =>
  Effect.suspend(() => {
    const terms = (
      query.replace(/-?[\w-]+:(?:"[^"]*"|[^\s)]+)/g, ' ').match(/[\p{L}\p{N}_]+(?:[./-][\p{L}\p{N}_]+)*/gu) ?? []
    ).filter(term => !/^(AND|OR|NOT)$/i.test(term));
    if (!terms.length || query.length > 256)
      return Effect.fail(new TrackerError({ message: 'searchIssues needs keywords up to 256 characters' }));
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      return Effect.fail(new TrackerError({ message: 'searchIssues limit must be an integer from 1 to 100' }));
    if (!['open', 'closed', 'all'].includes(state))
      return Effect.fail(new TrackerError({ message: 'searchIssues state must be open, closed or all' }));
    return Effect.succeed({ terms, state, limit });
  });

export const makeCommentWithAgentRequest = (c: Comment): Comment => {
  const agentRequest = findRequest(c.body);
  return agentRequest ? { ...c, agentRequest } : c;
};

export const formatAgentComment = (text: string) => (text.startsWith(':') ? `/agent${text}` : `/agent ${text}`);

export const writeProposal = (issue: number, proposal: Proposal) =>
  Effect.flatMap(Tracker, tracker => tracker.apply(issue, proposal)).pipe(
    Effect.filterOrFail(
      applied => applied.ok,
      applied => new TrackerError({ message: applied.reason ?? `${proposal.kind} was refused` })
    )
  );

export const writeAgentComment = (issue: number, text: string) =>
  writeProposal(issue, { kind: 'comment', body: formatAgentComment(text) });

export const makeIssueFilter =
  (filter: NonNullable<Parameters<Tracker['Service']['issues']>[0]> = {}) =>
  (t: Issue) =>
    (filter.state === undefined || t.state === filter.state) &&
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

export const formatIssueLinks = (t: Pick<Issue, 'stacksOn' | 'dependsOn'>) =>
  [
    ...(t.stacksOn === undefined ? [] : [`Stacks on #${t.stacksOn}`]),
    ...(t.dependsOn ?? []).map(n => `Depends on #${n}`),
  ].join('\n');

export const findBranchPull = (issues: Issue[], branch: string | undefined) =>
  issues
    .filter((t): t is Issue & Required<Pick<Issue, 'pull'>> => branch !== undefined && t.pull?.branch === branch)
    .toSorted((a, b) => Number(b.state === 'open') - Number(a.state === 'open') || b.number - a.number)[0];

export const isBotLogin = (login: string) => login.endsWith('[bot]');

export const formatWithheldNote = (author: string, what = 'comment', why = 'not a collaborator') =>
  `(${what} by @${author} withheld: ${why})`;

export const branchPrefix = 'agentgraph/';
export const isAgentBranch = (branch: string) => branch.startsWith(branchPrefix);

export const whyUnpushable = (path: string, modes: string[]) =>
  modes.some(mode => !['100644', '100755', '000000'].includes(mode))
    ? `${path} has mode ${modes.join(' to ')}; only regular files can be pushed`
    : /^\.github\//i.test(path) || /(^|\/)\.git(\/|$)/i.test(path)
      ? `${path} is under .github/ or .git/`
      : undefined;

export const writePushTree = (work: Checkout, from: string) =>
  Effect.gen(function* () {
    yield* readGit(work.git, ['add', '-A']);
    const tree = yield* readGit(work.git, ['write-tree']);
    const held = (yield* readGit(work.git, [
      'diff-tree',
      '-r',
      '--name-only',
      '--no-renames',
      from,
      tree,
      '--',
      '.github',
    ]))
      .split('\n')
      .filter(Boolean);
    if (!held.length) return { tree, held };
    yield* readGit(work.git, ['reset', '-q', from, '--', '.github']);
    return { tree: yield* readGit(work.git, ['write-tree']), held };
  });

export const makePushResult = (
  url: string | undefined,
  held: string[],
  reported: Set<string>
): Omit<Applied, 'proposal'> => {
  const fresh = held.filter(f => !reported.has(f));
  for (const path of held) reported.add(path);
  return {
    ok: fresh.length === 0,
    held,
    ...(url && { url }),
    ...(fresh.length > 0 && {
      reason: `${url ? `Pushed ${url}.` : 'Nothing pushed.'} Not pushed: ${fresh.map(f => `\`${f}\``).join(', ')}. Files under .github/ need a maintainer; do not claim they were added.`,
    }),
  };
};
