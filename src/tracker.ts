import { Context, type Effect, type Layer } from 'effect';
import type { Issue } from './event.ts';
import type { TrackerError } from './types.ts';

export class Tracker extends Context.Service<
  Tracker,
  {
    plugin: string;
    slug?: Effect.Effect<string, TrackerError>;
    studio?: string;
  }
>()('agentgraph/Tracker') {}

export type TrackerSetup<S = Tracker> = {
  layer: (trust?: readonly string[]) => Layer.Layer<S>;
  origin: { origin: string; mirror?: string; token?: Effect.Effect<string, TrackerError> };
  debounce?: boolean;
  writeAs?: (as: string | undefined, trust?: readonly string[]) => Layer.Layer<S>;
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

export const findPull = (issues: readonly Issue[], n: number, branch: string | undefined) => {
  const own = issues.find(t => t.number === n && t.pull);
  return findBranchPull(own ? [own] : [...issues], own?.pull?.branch ?? branch);
};

export const isBotLogin = (login: string) => login.endsWith('[bot]');

export const branchPrefix = 'agentgraph/';
export const isAgentBranch = (branch: string) => branch.startsWith(branchPrefix);
