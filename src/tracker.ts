import { randomUUID } from 'node:crypto';
import { Context, Effect, type Layer, Schema } from 'effect';
import type { Rpc } from 'effect/rpc';
import { makeSubject, type Comment, type Issue, type RunLink } from './event.ts';
import type { Proposal } from './proposal.ts';
import { runRequest } from './requests.ts';
import type { JsonValue } from './meta.ts';
import { type WriteHandlers, type Writes, writes } from './writes.ts';
import { type Checkout, TrackerError } from './types.ts';
import type { Instance } from './settings.ts';

export const currentRunLinkRef = Context.Reference<RunLink | undefined>('agentgraph/currentRunLink', {
  defaultValue: () => undefined,
});

export class Tracker extends Context.Service<
  Tracker,
  {
    plugin: string;
    writes: WriteHandlers;
    readData?: (number: number) => Effect.Effect<Record<string, JsonValue>, TrackerError>;
    writeData?: (number: number, owner: string, value: JsonValue) => Effect.Effect<void, TrackerError>;
    slug?: Effect.Effect<string, TrackerError>;
    studio?: string;
  }
>()('agentgraph/Tracker') {}

export type TrackerSetup<S = Tracker> = {
  layer: (trust?: readonly string[]) => Layer.Layer<S>;
  origin: { origin: string; mirror?: string; token?: Effect.Effect<string, TrackerError> };
  debounce?: boolean;
  writeAs?: (as: string | undefined, trust?: readonly string[]) => Layer.Layer<S>;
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
