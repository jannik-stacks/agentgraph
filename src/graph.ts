import type { Step } from './workflow.ts';
import type { Agent, Run, RunRecord } from './types.ts';

export const isOnIssue = <R extends Pick<RunRecord, 'issue'>>(run: R): run is R & Pick<Run, 'issue'> =>
  run.issue !== undefined;

export const getStepReturns = ({ does }: Step, agents: Record<string, Pick<Agent, 'returns'>>): Agent['returns'] =>
  'agent' in does ? (agents[does.agent]?.returns ?? []) : 'run' in does ? does.returns : [];
