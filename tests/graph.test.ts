import { makeIssueSubject } from './kit.ts';
import { describe, expect, it } from 'vitest';
import { formatStepDoer, getTrackerWrites, makeWorkflowGraph } from '../studio/src/graph/graph.ts';
import { begin } from '../src/workflow.ts';
import { fixture, graphs } from './fixtures.ts';
import { type Run } from '../src/types.ts';

describe('makeWorkflowGraph', () => {
  it.each(graphs)(
    'draws every workflow of the %s fixture with one node per step and a next edge between each pair',
    graph => {
      const { workflows, checks } = fixture(graph);
      for (const w of Object.values(workflows)) {
        const g = makeWorkflowGraph(w, checks);
        expect(g.nodes.map(n => n.step)).toEqual(w.steps);
        expect(g.edges.filter(e => e.kind === 'next')).toHaveLength(w.steps.length - 1);
        expect(g.edges.filter(e => e.kind === 'back')).toHaveLength(w.steps.filter(s => s.back).length);
      }
    }
  );

  it('says a closed workflow starts when an issue a run worked on closes, and marks the steps and checks whose agent reads traces', () => {
    const { workflows, checks } = fixture('kit');
    const issue = workflows.issue!;
    expect(makeWorkflowGraph({ ...issue, on: { closed: {} } }, checks).trigger).toBe('an issue a run worked on closes');
    const agents = {
      implementor: { returns: ['push' as const], reads: 'traces' as const },
      reviewer: { returns: ['comment' as const], reads: 'traces' as const },
    };
    const [triage, implement] = makeWorkflowGraph(issue, checks, undefined, agents).nodes;
    expect(triage!.agent).toBeUndefined();
    expect(implement!.agent!.reads).toBe('traces');
    expect(implement!.checks.find(c => c.name === 'docs-tone')).toMatchObject({ agent: 'reviewer', traces: true });
    expect(implement!.checks.find(c => c.name === 'safety')!.traces).toBeUndefined();
  });

  it('names the steps each step runs beside, and marks them all current while they run', () => {
    const { workflows, checks } = fixture('kit');
    const issue = workflows.issue!;
    const step = (name: string, more = {}) => ({ name, does: { agent: 'reviewer' }, checks: [], tries: 1, ...more });
    const flow = {
      ...issue,
      steps: [
        issue.steps[1]!,
        step('review-a', { reads: ['implement'], beside: ['review-b'] }),
        step('review-b', { reads: ['implement'], beside: ['review-a'] }),
        step('triage', { reads: ['review-a', 'review-b'] }),
      ],
    };
    const run = {
      ...begin(flow, { id: 'r', subject: makeIssueSubject(7), started: '2026-10-16T00:00:00Z' }),
      step: 'review-b',
    };
    const g = makeWorkflowGraph(flow, checks, run);
    expect(g.nodes.map(n => [n.step.name, n.beside, n.run?.current])).toEqual([
      ['implement', undefined, false],
      ['review-a', ['review-b'], true],
      ['review-b', ['review-a'], true],
      ['triage', undefined, false],
    ]);
  });

  it("lists what each agent step may write to GitHub from its agent's returns, and nothing on other steps", () => {
    const { workflows, checks } = fixture('kit');
    const agents = {
      triager: { returns: ['label' as const, 'back' as const, 'run' as const] },
      implementor: { returns: ['comment' as const, 'push' as const, 'pull_request' as const, 'ask' as const] },
    };
    const g = makeWorkflowGraph(workflows.issue!, checks, undefined, agents);
    const by = Object.fromEntries(g.nodes.map(n => [n.step.name, n.agent && getTrackerWrites(n.agent)]));
    expect(by).toEqual({
      triage: ['label'],
      implement: ['comment', 'push', 'pull_request', 'ask'],
      review: undefined,
      merge: undefined,
    });
  });

  it("names the model alias of each agent step's agent, and none where the agent sets none", () => {
    const { workflows, checks } = fixture('kit');
    const agents = { triager: { returns: [], model: 'gemini' }, implementor: { returns: [] } };
    const [triage, implement] = makeWorkflowGraph(workflows.issue!, checks, undefined, agents).nodes;
    expect(triage!.agent!.model).toBe('gemini');
    expect(implement!.agent!.model).toBeUndefined();
  });

  it('counts the worst case of the user loop as 29 sessions', () => {
    const { workflows, checks } = fixture('loop');
    const g = makeWorkflowGraph(workflows.align!, checks);
    expect(g.worst).toBe(29);
    expect(g.edges.find(e => e.kind === 'back')).toEqual({
      from: 'align',
      to: 'write',
      kind: 'back',
      until: 'the docs describe what the code does, and the code does what the docs promise',
      rounds: 3,
    });
  });

  it('leaves a wait step out of the worst case and its way back uncapped', () => {
    const { workflows, checks } = fixture('kit');
    const g = makeWorkflowGraph(workflows.issue!, checks);
    expect(g.worst).toBe(1 + 3 * 4 + 3 * 1);
    expect(g.edges.find(e => e.from === 'merge')).toEqual({ from: 'merge', to: 'implement', kind: 'back' });
  });

  it('names the trigger, the doer and the checks with their modes and kinds', () => {
    const { workflows, checks } = fixture('kit');
    const g = makeWorkflowGraph(workflows.issue!, checks);
    expect(g.trigger).toBe('a comment to the agent');
    const [triage, implement, review, merge] = g.nodes;
    expect(triage).toEqual({ step: workflows.issue!.steps[0], checks: [] });
    expect(formatStepDoer(triage!.step)).toBe('triager / triage');
    expect(implement!.checks[0]).toEqual({ name: 'safety', mode: 'stop' });
    expect(implement!.checks.find(c => c.name === 'docs-tone')).toEqual({
      name: 'docs-tone',
      mode: 'warn',
      agent: 'reviewer',
    });
    expect(formatStepDoer(review!.step)).toBe('reviewer / review-hunk');
    expect(formatStepDoer(merge!.step)).toBe('human');
    expect(formatStepDoer(workflows.merge!.steps[0]!)).toBe('script');
  });

  it('refuses a step that names a check the graph does not have', () => {
    const { workflows, checks } = fixture('kit');
    const { safety: _, ...rest } = checks;
    expect(() => makeWorkflowGraph(workflows.issue!, rest)).toThrow(
      'step implement names the check safety, which the graph does not have'
    );
  });

  it('draws a run over the graph: the current step, its tries, what was visited and the rounds taken', () => {
    const { workflows, checks } = fixture('kit');
    const w = workflows.issue!;
    const run: Run = {
      ...begin(w, { id: 'r1', subject: makeIssueSubject(7), started: 'now' }),
      step: 'implement',
      tries: 2,
      rounds: { review: 1 },
    };
    const g = makeWorkflowGraph(w, checks, run);
    expect(g.nodes.map(n => n.run)).toEqual([
      { tries: 0, current: false, visited: true },
      { tries: 2, current: true, visited: true },
      { tries: 0, current: false, visited: true },
      { tries: 0, current: false, visited: false },
    ]);
    expect(g.edges.find(e => e.from === 'review' && e.kind === 'back')!.taken).toBe(1);
    expect(g.edges.find(e => e.from === 'merge')!.taken).toBe(0);
  });

  it('marks every step visited once the run is done', () => {
    const { workflows, checks } = fixture('clarinet');
    const w = workflows.issue!;
    const run: Run = {
      ...begin(w, { id: 'r1', subject: makeIssueSubject(7), started: 'now' }),
      step: 'review',
      status: 'done',
    };
    expect(makeWorkflowGraph(w, checks, run).nodes.every(n => n.run?.visited)).toBe(true);
  });
});
