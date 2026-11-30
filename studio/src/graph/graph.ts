import { type Step, type Workflow, getStepReturns, getStepsTogether } from '../../../src/workflow.ts';
import type { Agent, Check, Run } from '../../../src/types.ts';

export type WorkflowGraph = {
  trigger: string;
  nodes: {
    step: string;
    doer: string;
    checks: { name: string; mode: Check['mode']; agent?: string; traces?: true }[];
    tries: number;
    each?: string;
    beside?: string[];
    dispatches?: true;
    writes?: Agent['returns'];
    model?: string;
    traces?: true;
    asides?: true;
    run?: { tries: number; current: boolean; visited: boolean };
  }[];
  edges: { from: string; to: string; kind: 'next' | 'back'; until?: string; rounds?: number; taken?: number }[];
  worst: number;
};

const github = new Set<Agent['returns'][number]>(['comment', 'push', 'pull_request', 'label', 'issue', 'merge', 'ask']);

const doer = ({ does }: Step) =>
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
            : event === 'feedback'
              ? "a person's review, comment or push, or a run that ends"
              : `${event.replace('_', ' ')}${(event === 'issues' || event === 'pull_request') && w.on[event]?.branches ? ` on ${w.on[event].branches.join(', ')}` : ''}`
    )
    .join(', ');

export function makeWorkflowGraph(
  w: Workflow,
  checks: Record<string, Pick<Check, 'mode' | 'agent'>>,
  run?: Pick<Run, 'step' | 'status' | 'tries' | 'rounds'>,
  agents: Record<string, Pick<Agent, 'returns' | 'reads' | 'model'>> = {}
): WorkflowGraph {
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

  const nodes: WorkflowGraph['nodes'] = w.steps.map((s, k) => ({
    step: s.name,
    doer: doer(s),
    checks: s.checks.map(name => {
      const agent = checks[name]?.agent;
      return {
        name,
        mode: checks[name]?.mode ?? 'block',
        ...(agent !== undefined && { agent }),
        ...(agent !== undefined && agents[agent]?.reads && { traces: true as const }),
      };
    }),
    tries: s.tries,
    ...(s.each !== undefined && { each: s.each }),
    ...(getStepsTogether(w.steps, s.name).length > 1 && {
      beside: getStepsTogether(w.steps, s.name).flatMap(o => (o === s ? [] : [o.name])),
    }),
    ...(getStepReturns(s, agents).includes('run') && { dispatches: true as const }),
    ...('agent' in s.does &&
      agents[s.does.agent] && { writes: agents[s.does.agent]!.returns.filter(k => github.has(k)) }),
    ...('agent' in s.does && agents[s.does.agent]?.model !== undefined && { model: agents[s.does.agent]!.model }),
    ...('agent' in s.does && agents[s.does.agent]?.reads && { traces: true as const }),
    ...('wait' in s.does && s.back && { asides: true as const }),
    ...(run && {
      run: { tries: running.includes(k) ? run.tries : 0, current: running.includes(k), visited: k <= reached },
    }),
  }));

  const edges: WorkflowGraph['edges'] = [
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
