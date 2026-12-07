import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Store } from '../src/store.ts';
import { findSubjects, readSubject } from '../src/subjects.ts';
import { reply, start } from './fixtures.ts';
import { git, issuePath, writeIssueAt } from './kit.ts';
import { world, services, say, comment, syncWithStarts } from './world.ts';
import { merging, waiting } from './tick-fixtures.ts';

const flow = merging.workflows.issue;
const heard = { ...merging, workflows: { issue: { ...flow, on: { ...flow.on, comment: 'answer' } } } };
const { issue_comment: _comments, ...work } = flow.on;
const routed = {
  ...merging,
  workflows: {
    issue: { ...flow, on: { ...work, issues: { label: 'agent:ready' } } },
    router: { ...flow, name: 'router', on: { issue_comment: {} }, steps: [flow.steps[0]!] },
  },
  agents: {
    ...merging.agents,
    implementor: { ...merging.agents.implementor!, tools: [...merging.agents.implementor!.tools, 'workflow.tell'] },
  },
};
const asked = 'the 0x prefixing has to be consistent across helpers';
const followUp = {
  kind: 'issue',
  relation: 'follow-up',
  title: 'Make 0x prefixing consistent',
  body: `${asked}\n\n## Done when\nEvery helper takes the same form.`,
};
const answer = { kind: 'comment', body: 'Filed "Make 0x prefixing consistent".' };
const replied = `${answer.body}\n\n#9`;

const land = (where: ReturnType<typeof world>, at: string) => {
  writeIssueAt(
    issuePath(where.tracker, 8),
    '---\ntitle: Add hello\nstate: merged\nauthor: agentgraph[bot]\n---\n\nCloses #7\n'
  );
  say(where, { issue: 8, kind: 'merged', actor: 'morgan', trusted: true, at });
};

const readOutcome = (run: ReturnType<typeof services>['run']) =>
  run(
    Effect.gen(function* () {
      const stored = yield* Effect.flatMap(Store, s => s.get('run-7'));
      const pull = yield* readSubject(8);
      const filed = (yield* findSubjects({ state: 'open' })).filter(t => t.labels.includes('follow-up'));
      return {
        status: stored?.status,
        replies: pull.events.flatMap(m => (m.actor === 'agentgraph[bot]' && m.comment ? [m.comment.body] : [])),
        filed: filed.map(t => t.title),
      };
    })
  );

const setup = () => {
  const where = world();
  git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
  return { where, ...services(where, [[start('f'), reply(followUp, answer)]]) };
};

describe('a plain comment on the pull request of a run', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-16T00:10:00.000Z') }));
  afterEach(() => void vi.useRealTimers());

  it('reaches the work run at a human wait when a router exists, though the run does not hear plain comments', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    say(where, comment(8, 'morgan', true, asked, '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, routed, { issue: 7, marked: true });
    await syncWithStarts(where, run, routed, { issue: 8, marked: true });
    expect([specs.length, (await run(Effect.flatMap(Store, s => s.list()))).map(r => r.id)]).toEqual([1, ['run-7']]);
  });

  it('is answered once at a human wait, and a later merge ends the run', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    say(where, comment(8, 'morgan', true, asked, '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, heard, { issue: 7, marked: true });
    land(where, '2026-10-16T00:08:00.000Z');
    await syncWithStarts(where, run, heard, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(await readOutcome(run)).toEqual({ status: 'done', replies: [replied], filed: [followUp.title] });
  });

  it('is handled when the merge lands in the same quiet window', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    say(where, comment(8, 'morgan', true, asked, '2026-10-16T00:00:05.000Z'));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, heard, { issue: 7, marked: true });
    await syncWithStarts(where, run, heard, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(await readOutcome(run)).toEqual({ status: 'done', replies: [replied], filed: [followUp.title] });
  });

  it('wakes the ended run when it comes after the merge', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, heard, { issue: 7, marked: true });
    say(where, comment(8, 'morgan', true, asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, heard, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(await readOutcome(run)).toEqual({ status: 'done', replies: [replied], filed: [followUp.title] });
  });

  it('wakes the ended run of a graph with a router, whatever the comment move', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    say(where, comment(8, 'morgan', true, asked, '2026-10-16T00:00:05.000Z'));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, routed, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(await readOutcome(run)).toEqual({ status: 'done', replies: [replied], filed: [followUp.title] });
  });

  it('stays silent once when the session proposes nothing', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    const { specs, run } = services(where, [[start('f'), reply()]]);
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    say(where, comment(8, 'morgan', true, 'thanks, nice work', '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, heard, { issue: 7, marked: true });
    await syncWithStarts(where, run, heard, { issue: 7, marked: true });
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('code can no longer change there');
    expect(await readOutcome(run)).toEqual({ status: 'done', replies: [], filed: [] });
  });

  it('reports a lost saved definition without starting a follow-up session', async () => {
    const { where, specs, run } = setup();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, heard, { issue: 7, marked: true });
    rmSync(join(where.data, 'run-7'), { recursive: true, force: true });
    say(where, comment(8, 'morgan', true, asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, heard, { issue: 8, marked: true });
    await syncWithStarts(where, run, heard, { issue: 7, marked: true });
    expect(logged.mock.calls.flat()).toContainEqual(expect.stringContaining('saved workflow definition is missing'));
    expect(specs.some(s => s.prompt.includes(asked))).toBe(false);
    expect((await run(Effect.flatMap(Store, store => store.get('run-7'))))?.definition).toBeUndefined();
  });
});
