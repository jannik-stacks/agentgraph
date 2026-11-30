import { Context, type Effect, type Layer } from 'effect';
import type { Comment, Issue } from './event.ts';
import type { JsonValue } from './meta.ts';
import type { TrackerError } from './types.ts';
import type { Instance } from './settings.ts';

export class Tracker extends Context.Service<
  Tracker,
  {
    plugin: string;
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
