import { describe, expect, it } from 'vitest';
import type { Graph } from '../src/folder.ts';
import type { AgentProposal } from '../src/proposal.ts';
import type { Step } from '../src/workflow.ts';
import { parseProposals, pickTryOutcome } from '../src/run/attempt.ts';

const step: Step = { name: 'code', does: { agent: 'coder' }, checks: [], tries: 1 };
const script: Step = { name: 'code', does: { run: 'make', tools: ['git.push'] }, checks: [], tries: 1 };
const graph = {
  agents: { coder: { returns: ['comment', 'push', 'pull_request', 'merge', 'issue'] } },
} as unknown as Graph;
const push: AgentProposal = { kind: 'push', branch: 'agent/1', message: 'fix' };
const comment: AgentProposal = { kind: 'comment', body: 'done' };
const facts = {
  step,
  graph,
  run: {},
  own: 'agent/1',
  base: 'main',
  proposals: [push],
  problems: [],
  replying: false,
  held: true,
  needsPull: false,
  merges: {},
  diff: 'diff --git a/x b/x\n+++ b/x\n+x',
  untouched: false,
  drafted: [],
  drafts: false,
  dirty: false,
};

describe('pickTryOutcome', () => {
  it.each([
    [
      'refuses a kind the step may not propose',
      { proposals: [{ kind: 'label' }] as AgentProposal[] },
      ['code may not propose label'],
    ],
    [
      'refuses changed files without a push',
      { proposals: [comment], dirty: true },
      ['files changed but nothing was pushed: end with a push proposal, which the engine commits and pushes, or ask'],
    ],
    [
      'refuses a comment-only answer to work that does not exist yet',
      { proposals: [comment], replying: true, held: false },
      ['a pass needs a pull request or an ask'],
    ],
    [
      'refuses a try that changed nothing',
      { proposals: [], held: false, diff: '' },
      ['no change was made: change the files the issue needs and push them, or ask'],
    ],
    [
      'refuses changed files without a push from a script with the push tool',
      { step: script, proposals: [], dirty: true },
      ['files changed but nothing was pushed: end with a push proposal, which the engine commits and pushes, or ask'],
    ],
    [
      'refuses a script with the push tool that changed nothing',
      { step: script, proposals: [], held: false, diff: '' },
      ['no change was made: change the files the issue needs and push them, or ask'],
    ],
  ])('%s', (_, given, problems) => {
    expect(pickTryOutcome({ ...facts, ...given })).toEqual({
      outcome: { kind: 'failed', checks: [], proposals: [], problems },
    });
  });

  it.each([
    [
      'asks for a pull request when the branch has none',
      { needsPull: true },
      ['a pass needs a pull request or an ask'],
    ],
    [
      'refuses a push to another branch',
      { proposals: [{ ...push, branch: 'other' }] },
      ["branch other is not this run's branch agent/1"],
    ],
    [
      'refuses a merge of a pull request from another branch',
      { proposals: [{ kind: 'merge', number: 4, head: 'x' }] as AgentProposal[], merges: { 4: 'other' } },
      ["merge #4 is not from this run's branch agent/1"],
    ],
    [
      'refuses a pull request into another base',
      {
        proposals: [
          { kind: 'pull_request', branch: 'agent/1', base: 'release', title: 't', body: 'b' },
        ] as AgentProposal[],
      },
      ["pull request base release is not this run's base main"],
    ],
    [
      'accepts a pull request into the run base',
      {
        proposals: [
          { kind: 'pull_request', branch: 'agent/1', base: 'main', title: 't', body: 'b' },
        ] as AgentProposal[],
      },
      [],
    ],
    [
      'refuses a push that leaves conflict markers',
      { diff: 'diff --git a/x b/x\n+++ b/x\n+<<<<<<< HEAD' },
      ['conflict markers left in x'],
    ],
    ['passes a clean push to the checks', {}, []],
  ])('%s', (_, given, problems) => {
    expect(pickTryOutcome({ ...facts, ...given })).toMatchObject({ problems });
  });

  it.each([
    [
      'ends on an ask',
      { proposals: [push, { kind: 'ask', question: 'which?' }] as AgentProposal[] },
      { kind: 'ask', question: 'which?' },
    ],
  ])('%s', (_, given, outcome) => {
    expect(pickTryOutcome({ ...facts, ...given })).toEqual({ outcome });
  });

  it.each([
    [
      'answers a comment that asked nothing of the files',
      { proposals: [comment], replying: true, untouched: true },
      true,
    ],
    ['does not answer when the files changed', { proposals: [comment], replying: true, untouched: false }, false],
    [
      'does not answer when the agent drafted a tool write',
      { proposals: [], replying: true, untouched: true, drafts: true },
      false,
    ],
  ])('%s', (_, given, answered) => {
    expect(pickTryOutcome({ ...facts, ...given })).toMatchObject({ answered });
  });

  it('stacks a pull request on the base run and lands a push onto its commit', () => {
    const verdict = pickTryOutcome({
      ...facts,
      base: 'agent/2',
      run: { stackBase: { branch: 'agent/2', pull: 3, sha: 'def' }, onto: { sha: 'abc' } },
      proposals: [
        push,
        { kind: 'pull_request', branch: 'agent/1', base: 'main', title: 't', body: 'Stacks on #9. Body' },
      ],
    });
    expect(verdict).toMatchObject({
      world: [
        { ...push, onto: 'abc' },
        { kind: 'pull_request', base: 'agent/2', body: 'Body\n\nStacks on #3' },
      ],
      problems: [],
    });
  });

  it('names the closed pull request a fresh branch replaces, once, ahead of the stack line', () => {
    const verdict = pickTryOutcome({
      ...facts,
      replaces: 5,
      run: { stackBase: { branch: 'agent/2', pull: 3, sha: 'def' } },
      proposals: [{ kind: 'pull_request', branch: 'agent/1', base: 'main', title: 't', body: 'Replaces #5\nBody' }],
    });
    expect(verdict).toMatchObject({
      world: [{ kind: 'pull_request', body: 'Body\n\nReplaces #5\n\nStacks on #3' }],
    });
  });

  it.each([
    ['a GitHub review comment id', '5', 0],
    ['a folder tracker comment id', '8-1a2b3c4d', 0],
    ['a path', '../../../issues/7/comments#', 1],
    ['an encoded path', '%2e%2e', 1],
  ])('reads %s as the comment a reply goes under', (_, under, problems) => {
    const reply = `\`\`\`agentgraph\n${JSON.stringify([{ kind: 'comment', body: 'b', under }])}\n\`\`\``;
    expect(parseProposals(reply, true).problems).toHaveLength(problems);
  });

  it('turns an ask about the runner into a question', () => {
    const proposals = [push, { kind: 'ask', runner: 'no network' }] as AgentProposal[];
    expect(pickTryOutcome({ ...facts, proposals })).toEqual({ outcome: { kind: 'ask', question: 'no network' } });
  });
});
