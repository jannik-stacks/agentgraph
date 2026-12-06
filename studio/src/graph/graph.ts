import { type Step, type Workflow, getStepTools, getStepsTogether } from '../../../src/workflow.ts';
import { readToolKind } from '../../../src/plugins/proposal.ts';
import type { Agent, Check } from '../../../src/schemas.ts';
import type { Run } from '../../../src/record.ts';

export type WorkflowGraph = ReturnType<typeof makeWorkflowGraph>;

const writes = new Set(['comment', 'push', 'pull_request', 'label', 'issue', 'merge']);

export const getTrackerWrites = (agent: Pick<Agent, 'tools'>) =>
  agent.tools.flatMap(readToolKind).filter(k => writes.has(k));

export const getStepKind = ({ does }: Step) => ('agent' in does ? 'agent' : 'run' in does ? 'script' : 'human');

export const formatStepDoer = ({ does }: Step) =>
  'agent' in does ? (does.skill ? `${does.agent} / ${does.skill}` : does.agent) : 'run' in does ? 'script' : 'human';

const formatTrigger = (w: Workflow) =>
  Object.entries(w.on)
    .flatMap(([event, t]) =>
      typeof t === 'string'
        ? []
        : event === 'issue_comment'
          ? 'a comment to the agent'
          : event === 'dispatch'
            ? 'dispatched'
            : event === 'closed'
              ? 'an issue a run worked on closes'
              : event.replace('_', ' ')
    )
    .join(', ');

export function makeWorkflowGraph(
  w: Workflow,
  checks: Record<string, Pick<Check, 'mode' | 'agent'>>,
  run?: Pick<Run, 'step' | 'status' | 'tries' | 'rounds'>,
  agents: Record<string, Pick<Agent, 'tools' | 'reads' | 'model'>> = {}
) {
  const index = (name: string) => w.steps.findIndex(s => s.name === name);
  const loops = w.steps.flatMap((s, from) =>
    s.back?.rounds !== undefined && !('wait' in s.does) ? [{ to: index(s.back.to), from, rounds: s.back.rounds }] : []
  );
  const visits = (k: number) => 1 + loops.reduce((n, l) => (l.to <= k && k <= l.from ? n + l.rounds : n), 0);
  const worst = w.steps.reduce((n, s, k) => n + ('agent' in s.does ? s.tries * visits(k) : 0), 0);

  const running = run ? getStepsTogether(w.steps, run.step).map(s => index(s.name)) : [];
  const current = running.at(-1) ?? -1;
  const reached = run
    ? run.status === 'done'
      ? w.steps.length - 1
      : Math.max(current, ...w.steps.map((s, k) => ((run.rounds[s.name] ?? 0) > 0 ? k : -1)))
    : -1;

  const nodes = w.steps.map((s, k) => ({
    step: s,
    ...('agent' in s.does && agents[s.does.agent] && { agent: agents[s.does.agent]! }),
    checks: s.checks.map(name => {
      const check = checks[name];
      if (!check) throw new Error(`step ${s.name} names the check ${name}, which the graph does not have`);
      return {
        name,
        ...check,
        ...(check.agent !== undefined && agents[check.agent]?.reads && { traces: true as const }),
      };
    }),
    ...(getStepsTogether(w.steps, s.name).length > 1 && {
      beside: getStepsTogether(w.steps, s.name).flatMap(o => (o === s ? [] : [o.name])),
    }),
    ...(getStepTools(s, agents).flatMap(readToolKind).includes('run') && { dispatches: true as const }),
    ...(run && {
      run: { tries: running.includes(k) ? run.tries : 0, current: running.includes(k), visited: k <= reached },
    }),
  }));

  const edges: { from: string; to: string; kind: 'next' | 'back'; until?: string; rounds?: number; taken?: number }[] =
    [
      ...w.steps.slice(1).map((s, k) => ({ from: w.steps[k]!.name, to: s.name, kind: 'next' as const })),
      ...w.steps.flatMap(s =>
        s.back
          ? [
              {
                from: s.name,
                kind: 'back' as const,
                ...s.back,
                ...(run && { taken: run.rounds[s.name] ?? 0 }),
              },
            ]
          : []
      ),
    ];
  return { trigger: formatTrigger(w), nodes, edges, worst };
}
