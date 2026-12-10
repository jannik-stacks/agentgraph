import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { syncIssue } from '../src/run/sync.ts';
import { begin } from '../src/workflow.ts';
import { Store } from '../src/store.ts';
import { Sandbox } from '../src/sandbox.ts';
import { makeCliCall, reply, start } from './fixtures.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { git, issuePath, writeIssueAt, makeIssueSubject } from './kit.ts';
import { world, services, say, comment, makeTestEvent, readTrace, syncWithStarts, takeStarts } from './world.ts';
import { merging, waiting } from './tick-fixtures.ts';
import { writeReplyTarget } from '../src/plugins/replies.ts';
import { writeRun } from '../src/run/settle.ts';
import { readSubject } from '../src/subjects.ts';
import { writeThreadTargets } from '../src/plugins/thread-ledger.ts';

const ask = (text: string, at: string) =>
  runInstruction(merging, makeCliCall('answer', { issue: 7, run: 'run-7', at, input: { text } }), true);

const issue = merging.workflows.issue;
const hears = (on: Partial<(typeof issue)['on']>) => ({
  ...merging,
  workflows: { issue: { ...issue, on: { ...issue.on, ...on } } },
});
const all = hears({ comment: 'answer' });
const at = (s: number) => `2026-10-16T00:00:0${s}.000Z`;
const open = () => {
  const where = world();
  git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
  return where;
};

describe('syncIssue on the on: map of a workflow', () => {
  it('replays a source-owned terminal notice without an engine reply obligation', async () => {
    const where = open();
    writeIssueAt(issuePath(where.tracker, 8), '---\ntitle: Pull\nstate: open\nauthor: morgan\n---\n\nReview.\n');
    const note = comment(8, 'morgan', false, 'Please fix', at(3));
    say(where, { ...note, comment: { ...note.comment!, id: 'line', path: 'a.ts', line: 1 } });
    const { run } = services(where, []);
    await run(waiting(where));
    const current = (await run(Effect.flatMap(Store, store => store.get('run-7'))))!;
    await run(Effect.flatMap(Store, store => store.put({ ...current, status: 'stopped', ended: at(4) })));
    await writeThreadTargets(join(where.data, 'plugins', 'folder'), 'run-7', [{ issue: 8, id: 'line', under: 'line' }]);
    await takeStarts(where, run, merging);
    const issue = await run(readSubject(8));
    expect(
      issue.events.flatMap(event =>
        event.comment?.body.includes('without answering this thread') ? [event.comment.under] : []
      )
    ).toEqual(['line']);
    expect((await run(Effect.flatMap(Store, store => store.get('run-7'))))?.pendingReplies).toBeUndefined();
  });
  it('posts one skipped-thread notice when a run stops', async () => {
    const where = open();
    writeIssueAt(issuePath(where.tracker, 8), '---\ntitle: Pull\nstate: open\nauthor: morgan\n---\n\nReview.\n');
    const note = comment(8, 'morgan', true, 'Please fix', at(3));
    say(where, { ...note, comment: { ...note.comment!, id: 'line', path: 'a.ts', line: 1 } });
    const { run } = services(where, []);
    await run(waiting(where));
    await writeReplyTarget(join(where.data, 'plugins', 'folder'), {
      issue: 8,
      comment: { id: 'remark', under: 'line' },
    });
    const current = (await run(Effect.flatMap(Store, store => store.get('run-7'))))!;
    await run(writeRun(merging, { ...current, replyTo: [{ issue: 8, id: 'remark' }], status: 'stopped' }));
    await syncWithStarts(where, run, merging, { issue: 7 });
    const issue = await run(readSubject(8));
    expect(
      issue.events.flatMap(event =>
        event.comment?.body.includes('without answering this thread') ? [event.comment.under] : []
      )
    ).toEqual(['line']);
  });
  it('wakes a run at merge once on trusted comments without /agent, but not on bot or outsider ones', async () => {
    const where = open();
    say(where, comment(8, 'agentgraph[bot]', false, 'Pushed the fix.', at(3)));
    say(where, comment(8, 'mallory', false, 'rewrite everything', at(4)));
    say(where, comment(8, 'morgan', true, 'rename hello to greet', at(5)));
    say(where, comment(8, 'morgan', true, 'and keep the tests', at(6)));
    const { specs, run } = services(where, [[start('f'), reply()]]);
    await run(waiting(where));
    const touched = await syncWithStarts(where, run, all, { issue: 7 });
    expect(touched.map(r => [r.id, r.step, r.status])).toEqual([['run-7', 'merge', 'waiting']]);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('rename hello to greet');
    expect(specs[0]!.prompt).toContain('and keep the tests');
    expect(specs[0]!.prompt).toContain('then call no tool');
    expect(specs[0]!.prompt).not.toContain('rewrite everything');
    expect(await syncWithStarts(where, run, all, { issue: 7 })).toEqual([]);
    expect(specs).toHaveLength(1);
  });

  const catchUps = (where: ReturnType<typeof world>) =>
    readTrace(where.data, 'run-7').filter(t => JSON.stringify(t).includes('Catch-up failed')).length;
  const stored = (run: ReturnType<typeof services>['run']) => run(Effect.flatMap(Store, s => s.get('run-7')));

  it('continues catch-up when an unrelated old run has no saved definition', async () => {
    const where = open();
    const { run } = services(where, []);
    await run(waiting(where));
    writeIssueAt(issuePath(where.tracker, 9), '---\ntitle: Other\nstate: open\nauthor: morgan\n---\n\nOther.\n');
    const old = {
      ...begin(issue, { id: 'old-9', subject: makeIssueSubject(9), started: '2026-10-15T00:00:00.000Z' }),
      status: 'done' as const,
      ended: '2026-10-15T01:00:00.000Z',
    };
    await run(Effect.flatMap(Store, store => store.put(old)));
    await run(syncIssue(merging));
    expect([catchUps(where), (await run(Effect.flatMap(Store, store => store.get(old.id))))?.status]).toEqual([
      1,
      'done',
    ]);
  });

  it('retries a failing catch-up once, then waits until the base, branch or graph moves', async () => {
    const where = open();
    const { run } = services(where, []);
    await run(waiting(where));
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect((await stored(run))?.blocked).toMatchObject({ graph: merging.definition!.hash, retry: true });
    await syncWithStarts(where, run, merging, { issue: 7 });
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect(catchUps(where)).toBe(2);
    const after = await stored(run);
    expect(after).toMatchObject({ status: 'waiting', blocked: { graph: merging.definition!.hash } });
    expect(after?.blocked?.retry).toBeUndefined();
    expect(after?.retried).toBeUndefined();
  });

  it('tries a branch pushed during a failing catch-up retry', async () => {
    const where = open();
    const { run } = services(where, []);
    await run(waiting(where));
    await syncWithStarts(where, run, merging, { issue: 7 });
    const seed = join(where.root, 'seed');
    let pushed = false;
    const pushing = Effect.updateService(syncIssue(merging, { issue: 7 }), Sandbox, sandbox => ({
      ...sandbox,
      checkout: (...a: Parameters<typeof sandbox.checkout>) =>
        Effect.andThen(
          Effect.sync(() => {
            if (pushed) return;
            pushed = true;
            writeFileSync(join(seed, 'pushed.txt'), 'pushed\n');
            git(seed, 'add', '-A');
            git(seed, 'commit', '-qm', 'Pushed');
            git(seed, 'push', '-q', where.origin, 'HEAD:agentgraph/7');
          }),
          sandbox.checkout(...a)
        ),
    }));
    await run(pushing);
    expect(catchUps(where)).toBe(2);
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect(catchUps(where)).toBe(3);
  });

  it('keeps the retry of an aside after a failed catch-up', async () => {
    const where = open();
    const { run } = services(where, []);
    await run(waiting(where));
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect(catchUps(where)).toBe(1);
    await run(ask('why the greeting?', at(5)));
    await run(syncIssue(merging, { issue: 7 }));
    const after = await stored(run);
    expect(after).toMatchObject({ status: 'waiting', retried: true });
    expect(after?.waiting).toBeUndefined();
  });

  it('keeps the retry of a catch-up after a failed aside', async () => {
    const where = open();
    const { run } = services(where, []);
    await run(Effect.andThen(waiting(where), ask('why the greeting?', at(5))));
    await run(syncIssue(merging, { issue: 7 }));
    expect(await stored(run)).toMatchObject({ retried: true, blocked: { retry: true } });
    const answered = services(where, [[start('f'), reply({ kind: 'comment', body: 'For the example.' })]]);
    await syncWithStarts(where, answered.run, merging, { issue: 7 });
    expect(catchUps(where)).toBe(2);
  });

  it.each([
    ['answers it in an aside', {}, 1],
    ['leaves it as context', { comment: 'none' as const }, 0],
  ])('%s on an unmarked comment when on is %o', async (_, on, sessions) => {
    const where = open();
    say(where, comment(8, 'morgan', true, 'rename hello to greet', at(5)));
    const { specs, run } = services(where, [[start('f'), reply()]]);
    await run(waiting(where));
    await syncWithStarts(where, run, hears(on), { issue: 7 });
    expect(specs).toHaveLength(sessions);
  });

  it('answers a changes-requested review with its line comments when the workflow says so', async () => {
    const where = open();
    const line = { ...comment(8, 'morgan', true, 'rename this', at(4)) };
    say(where, { ...line, comment: { ...line.comment!, path: 'hello.txt', line: 1 } });
    say(
      where,
      makeTestEvent({ issue: 8, kind: 'changes_requested', actor: 'morgan', trusted: true, at: at(5), id: 'r1' })
    );
    const { specs, run } = services(where, [[start('f'), reply()]]);
    await run(waiting(where));
    await syncWithStarts(where, run, hears({ changes_requested: 'answer' }), { issue: 7 });
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('hello.txt:1');
    expect(specs[0]!.prompt).toContain('changes requested');
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ step: 'merge' });
    expect(readTrace(where.data, 'run-7').find(t => 'outcome' in t)).toMatchObject({ outcome: { kind: 'answer' } });
  });

  it('answers an unmarked comment in an aside of the live work run instead of starting the router, and nowhere else', async () => {
    const where = open();
    writeIssueAt(
      issuePath(where.tracker, 9),
      '---\ntitle: Other\nstate: open\nauthor: morgan\nlabels: []\n---\n\nOther.\n'
    );
    const step = { ...issue.steps[0]!, does: { agent: 'router' }, checks: [] };
    const router = { ...issue, name: 'router', on: { issue_comment: {} }, steps: [step] };
    const kit = {
      ...merging,
      workflows: { issue: { ...issue, on: { issues: { label: 'ready' }, comment: 'answer' as const } }, router },
      agents: { ...merging.agents, router: { ...merging.agents.implementor!, tools: ['workflow.tell'] } },
    };
    say(where, comment(8, 'morgan', true, 'thanks, looks good', at(5)));
    say(where, comment(9, 'morgan', true, 'unrelated note', at(5)));
    const { specs, run } = services(where, [[start('r'), reply()]]);
    await run(waiting(where));
    const touched = await syncWithStarts(where, run, kit);
    expect(touched.map(r => [r.id, r.workflow])).toEqual([['run-7', 'issue']]);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('thanks, looks good');
    expect(specs[0]!.prompt).toContain('A person said this on #7');
    expect(await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(9) })))).toEqual([]);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ step: 'merge', status: 'waiting' });
  });
});

describe('a plain review reply next to a waiting run', () => {
  it('gets 👀 once from the tracker', async () => {
    const where = open();
    const m = comment(8, 'morgan', true, 'why this name?', at(5));
    say(where, { ...m, comment: { ...m.comment!, id: 'r5', path: 'hello.txt', line: 1 } });
    const { run } = services(where, [[start('f'), reply()]]);
    await run(waiting(where));
    await syncWithStarts(where, run, merging, { issue: 7 });
    await syncWithStarts(where, run, merging, { issue: 7 });
    const runs = await run(Effect.flatMap(Store, s => s.list()));
    const reacted = runs.flatMap(r =>
      readTrace(where.data, r.id).flatMap(t => ('plugin' in t && t.plugin === 'folder' ? [t.data] : []))
    );
    expect([readFileSync(issuePath(where.tracker, 8, 'reactions'), 'utf8'), reacted]).toEqual([
      'eyes r5\n',
      [{ kind: 'react', comment: 'r5', review: true }],
    ]);
  });
});
