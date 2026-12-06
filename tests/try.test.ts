import { Result, Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import { Drafted } from '../src/plugins/proposal.ts';
import { EngineProposal } from '../src/proposal.ts';
import type { Step } from '../src/workflow.ts';
import { pickTryOutcome } from '../src/run/attempt.ts';
import { takeOutcomeDrafts } from '../src/plugins/outcomes.ts';

const step: Step = { name: 'code', does: { agent: 'coder' }, checks: [], tries: 1 };
const tools = ['folder.comment', 'git.push', 'folder.openPr', 'folder.merge', 'folder.issue'];
const push: Drafted = { kind: 'push', branch: 'agent/1', message: 'fix' };
const comment: Drafted = { kind: 'comment', body: 'done' };
const facts = {
  step,
  run: {},
  proposals: [push] as readonly Drafted[],
  problems: [],
  diff: 'diff --git a/x b/x\n+++ b/x\n+x',
};
type Flags = Partial<Record<'replying' | 'held' | 'pulled' | 'untouched' | 'changed' | 'dirty', true>>;
const settled: Flags = { held: true, pulled: true, changed: true };
type Given = Partial<Omit<Parameters<typeof pickTryOutcome>[0], 'verdict' | 'plan' | 'proposals'>> & {
  proposals?: readonly Drafted[];
  tools?: string[];
  view?: object;
  base?: string;
};

const decide = async (
  { tools: granted = tools, view, base = 'main', ...given }: Given = {},
  flags = settled,
  extra: unknown[] = []
) => {
  const o = { ...facts, ...given };
  const frozen = [...o.proposals, ...extra].map(draft => ({ plugin: 'git', draft }));
  const run = { subject: { plugin: 'folder', id: '7' }, branch: 'agent/1', ...view } as never;
  const { verdict, plan } = await takeOutcomeDrafts({ run, frozen, tools: granted, base, ...flags }, {} as never);
  return pickTryOutcome({
    ...o,
    proposals: o.proposals.filter(Schema.is(EngineProposal)),
    verdict: verdict!,
    plan: plan!,
  });
};
const failed = (problems: string[]) => ({ outcome: { kind: 'failed', checks: [], proposals: [], problems } });
const unpushed =
  'files changed but nothing was pushed: end with a push proposal, which the engine commits and pushes, or ask';
const needsPull = 'a pass needs a pull request or an ask';
const idle = 'no change was made: change the files the issue needs and push them, or ask';

describe('the precedence of a try outcome', async () => {
  it('row 2: an ungranted back fails before an ask', async () => {
    const proposals = [
      { kind: 'back', why: 'redo' },
      { kind: 'ask', question: 'which?' },
    ] as Drafted[];
    expect(await decide({ proposals, problems: ['refused tool'] as never })).toEqual(
      failed(['refused tool', 'code may not propose back'])
    );
  });

  it('row 3: an ask ends the try and drops the problems', async () => {
    const proposals = [push, { kind: 'ask', question: 'which?' }] as Drafted[];
    expect(await decide({ proposals, diff: '' }, { pulled: true })).toEqual({
      outcome: { kind: 'ask', question: 'which?' },
    });
  });

  it('row 3: an ask about the runner becomes a question', async () => {
    const proposals = [push, { kind: 'ask', runner: 'no network' }] as Drafted[];
    expect(await decide({ proposals })).toEqual({ outcome: { kind: 'ask', question: 'no network' } });
  });

  it('row 4: changed files without a push fail before a comment-only reply to unheld work', async () => {
    expect(
      await decide({ proposals: [comment] }, { replying: true, pulled: true, changed: true, dirty: true })
    ).toEqual(failed([unpushed]));
  });

  it('row 4: a script with the push tool that changed files without a push fails', async () => {
    const script: Step = { name: 'code', does: { run: 'make', tools: ['git.push'] }, checks: [], tries: 1 };
    expect(await decide({ step: script, proposals: [], tools: ['git.push'] }, { ...settled, dirty: true })).toEqual(
      failed([unpushed])
    );
  });

  it('row 5: a comment-only reply to work that does not exist yet fails with the carried problems', async () => {
    expect(
      await decide({ proposals: [comment], problems: ['refused tool'] as never }, { replying: true, changed: true })
    ).toEqual(failed(['refused tool', needsPull]));
  });

  it('row 6: a try without a pull request carries the need to the checks', async () => {
    expect(await decide({}, { held: true, changed: true })).toMatchObject({ problems: [needsPull] });
  });

  it('row 7: a try that changed nothing fails with only the idle text, over a carried row 6', async () => {
    expect(await decide({ proposals: [], diff: '', problems: ['refused tool'] as never }, {})).toEqual(failed([idle]));
  });

  it('row 7: a script with the push tool that changed nothing fails', async () => {
    const script: Step = { name: 'code', does: { run: 'make', tools: ['git.push'] }, checks: [], tries: 1 };
    expect(await decide({ step: script, proposals: [], diff: '', tools: ['git.push'] }, {})).toEqual(failed([idle]));
  });

  it.each([
    ['answers a comment that asked nothing of the files', { replying: true, untouched: true }, [], true],
    ['does not answer when the files changed', { replying: true }, [], false],
    ['does not answer when a draft is not a proposal', { replying: true, untouched: true }, [{ kind: 'x' }], false],
  ] as [string, Flags, unknown[], boolean][])('row 8: %s', async (_, flags, malformed, answered) => {
    expect(await decide({ proposals: [comment] }, { ...settled, ...flags }, malformed)).toMatchObject({ answered });
  });

  it('rows 9 and 10: carried problems go on to the checks', async () => {
    expect(await decide({ diff: 'diff --git a/x b/x\n+++ b/x\n+<<<<<<< HEAD' })).toMatchObject({
      problems: ['conflict markers left in x'],
      answered: false,
    });
  });

  it('row 11: a granted back goes on to the checks', async () => {
    const back = { kind: 'back', why: 'redo' } as const;
    expect(await decide({ step: { ...step, back: { to: 'plan' } }, proposals: [back] })).toMatchObject({
      back,
      problems: [],
    });
  });

  it('row 12: a clean push lands', async () => {
    expect(await decide()).toEqual({
      world: { controls: [], pushes: [push], plan: [] },
      back: undefined,
      problems: [],
      answered: false,
    });
  });
});

describe('pickTryOutcome', async () => {
  it.each([
    [
      'refuses a push to another branch',
      { proposals: [{ ...push, branch: 'other' }] },
      ["branch other is not this run's branch agent/1"],
    ],
    [
      'refuses a merge when the run branch has no open pull request',
      { proposals: [{ kind: 'merge', number: 4, head: 'x' }] as Drafted[] },
      ["merge #4 is not from this run's branch agent/1"],
    ],
    [
      'refuses a pull request into another base',
      { proposals: [{ kind: 'pull_request', branch: 'agent/1', base: 'release', title: 't', body: 'b' }] as Drafted[] },
      ["pull request base release is not this run's base main"],
    ],
    [
      'accepts a pull request into the run base',
      { proposals: [{ kind: 'pull_request', branch: 'agent/1', base: 'main', title: 't', body: 'b' }] as Drafted[] },
      [],
    ],
    [
      'carries a protected label to the checks',
      { proposals: [push, { kind: 'label', add: ['agent:done'] }] as Drafted[] },
      ['label failed: only a human adds or removes agent:done'],
    ],
  ])('%s', async (_, given, problems) => {
    expect(await decide(given)).toMatchObject({ problems });
  });

  it('stacks a pull request on the base run and lands a push onto its commit', async () => {
    const stackBase = { branch: 'agent/2', pull: 3, sha: 'def' };
    const verdict = await decide({
      base: 'agent/2',
      view: { stackBase },
      run: { onto: { sha: 'abc' } },
      proposals: [
        push,
        { kind: 'pull_request', branch: 'agent/1', base: 'main', title: 't', body: 'Stacks on #9. Body' },
      ],
    });
    expect(verdict).toMatchObject({
      world: {
        pushes: [{ ...push, onto: 'abc' }],
        plan: [{ proposal: { kind: 'pull_request', base: 'agent/2', body: 'Body\n\nStacks on #3' } }],
      },
      problems: [],
    });
  });

  it.each([
    ['a GitHub review comment id', '5', true],
    ['a folder tracker comment id', '8-1a2b3c4d', true],
    ['a path', '../../../issues/7/comments#', false],
    ['an encoded path', '%2e%2e', false],
  ])('reads %s as the comment a reply goes under', (_, under, ok) => {
    expect(Result.isSuccess(Schema.decodeUnknownResult(Drafted)({ kind: 'comment', body: 'b', under }))).toBe(ok);
  });
});
