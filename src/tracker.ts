import { randomUUID } from 'node:crypto';
import { type ToolContext } from './plugin.ts';
import { Context, Effect, type Layer, Schema } from 'effect';
import type { Rpc } from 'effect/rpc';
import { makeSubject, type Comment, type Issue, type RunLink } from './event.ts';
import type { Proposal } from './proposal.ts';
import { runRequest } from './requests.ts';
import type { JsonValue } from './meta.ts';
import { type WriteHandlers, type Writes, writes } from './writes.ts';
import { type Checkout, TrackerError, type InstanceHost } from './types.ts';
import type { Instance } from './settings.ts';

export const currentRunLinkRef = Context.Reference<RunLink | undefined>('agentgraph/currentRunLink', {
  defaultValue: () => undefined,
});

export class Tracker extends Context.Service<
  Tracker,
  InstanceHost['tracker'] & {
    plugin: string;
    base: Effect.Effect<string, TrackerError>;
    searchIssues: (
      ...args: Parameters<ToolContext['tracker']['searchIssues']>
    ) => Effect.Effect<Awaited<ReturnType<ToolContext['tracker']['searchIssues']>>, TrackerError>;
    writes: WriteHandlers;
    readData?: (number: number) => Effect.Effect<Record<string, JsonValue>, TrackerError>;
    writeData?: (number: number, owner: string, value: JsonValue) => Effect.Effect<void, TrackerError>;
    slug?: Effect.Effect<string, TrackerError>;
    studio?: string;
  }
>()('agentgraph/Tracker') {}

export type TrackerSetup = {
  layer: (trust?: readonly string[]) => Layer.Layer<Tracker>;
  origin: { origin: string; mirror?: string; token?: Effect.Effect<string, TrackerError> };
  debounce?: boolean;
  writeAs?: (as: string | undefined, trust?: readonly string[]) => Layer.Layer<Tracker>;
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

export const runWrite = <R extends keyof Writes>(
  name: R,
  issue: number,
  payload: Rpc.Payload<Writes[R]>,
  operation?: string
): Effect.Effect<Rpc.Success<Writes[R]>, TrackerError, Tracker> =>
  Effect.gen(function* () {
    const tracker = yield* Tracker;
    const handle = tracker.writes[name];
    if (!handle) return yield* new TrackerError({ message: `tracker ${tracker.plugin} does not handle ${name}` });
    const link = yield* currentRunLinkRef;
    const binding = {
      caller: 'engine',
      subject: makeSubject(tracker, issue),
      operation: operation ?? link?.operation ?? randomUUID(),
    };
    const where = `${name} to plugin ${tracker.plugin}`;
    const request = writes[name];
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const send = (decoded: unknown) =>
      runPromise(handle(decoded as Rpc.Payload<Writes[R]>, binding) as Effect.Effect<unknown, TrackerError>);
    return (yield* Effect.tryPromise({
      try: () =>
        runRequest(where, request, 'encode', payload, encoded => runRequest(where, request, 'decode', encoded, send)),
      catch: e => (Schema.is(TrackerError)(e) ? e : new TrackerError({ message: `${where}: ${String(e)}` })),
    })) as Rpc.Success<Writes[R]>;
  });

export const writeSubject = (issue: number, proposal: Proposal, work?: Checkout) =>
  Effect.flatMap(currentRunLinkRef, link =>
    runWrite('subject.write', issue, { proposal, ...(link && { link }), ...(work && { work }) })
  );

export const writeProposal = (issue: number, proposal: Proposal) =>
  writeSubject(issue, proposal).pipe(
    Effect.filterOrFail(
      applied => applied.ok,
      applied => new TrackerError({ message: applied.reason ?? `${proposal.kind} was refused` })
    )
  );
