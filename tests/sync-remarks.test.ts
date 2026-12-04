import { join } from 'node:path';
import { Effect, Stream } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncIssue } from '../src/run/sync.ts';
import { pickOwnerRun } from '../src/run/events.ts';
import { TrackerError } from '../src/types.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { begin } from '../src/workflow.ts';
import { findSubjects, readSubject, Subjects, WriteSubject } from '../src/subjects.ts';
import { Store } from '../src/store.ts';
import { Session } from '../src/session.ts';
import { type Event, readIssueNumber } from '../src/event.ts';
import type { Proposal } from '../src/proposal.ts';
import { reply, start, wrote, wrapRequest } from './fixtures.ts';
import { runSteps } from '../src/run/steps.ts';
import { git, issuePath, writeIssueAt, makeIssueSubject } from './kit.ts';
import {
  readPendingKeys as readPending,
  takeStarts,
  world,
  services,
  say,
  comment,
  readTrace,
  push,
  pullRequest,
  syncWithStarts,
} from './world.ts';
import { merging, waiting } from './tick-fixtures.ts';

const flow = merging.workflows.issue;
const { issue_comment: _heard, ...work } = flow.on;
const routed = {
  ...merging,
  workflows: {
    issue: { ...flow, on: { ...work, issues: { label: 'agent:ready' } } },
    router: { ...flow, name: 'router', on: { issue_comment: {} }, steps: [flow.steps[0]!] },
  },
  agents: {
    ...merging.agents,
    implementor: { ...merging.agents.implementor!, returns: [...merging.agents.implementor!.returns, 'tell' as const] },
  },
};
const asked = 'the 0x prefixing has to be consistent across helpers';
const followUp = {
  kind: 'issue',
  relation: 'follow-up',
  title: 'Make 0x prefixing consistent',
  body: `${asked}\n\n## Done when\nEvery helper takes the same form.`,
};
const answer = { kind: 'comment', body: 'Filed a follow-up.' };

const inline = (body: string, at: string): Event => {
  const m = comment(8, 'morgan', true, body, at);
  return { ...m, comment: { ...m.comment!, id: `r-${at}`, path: 'hello.txt', line: 1 } };
};

const land = (where: ReturnType<typeof world>, at: string) => {
  writeIssueAt(
    issuePath(where.tracker, 8),
    '---\ntitle: Add hello\nstate: merged\nauthor: agentgraph[bot]\n---\n\nCloses #7\n'
  );
  say(where, { issue: 8, kind: 'merged', actor: 'morgan', trusted: true, at });
};

const setup = (...turns: Parameters<typeof services>[1]) => {
  const where = world();
  git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
  return { where, ...services(where, turns.length ? turns : [[start('f'), reply(followUp, answer)]]) };
};

const readOutcome = (run: ReturnType<typeof services>['run']) =>
  run(
    Effect.gen(function* () {
      const stored = yield* Effect.flatMap(Store, s => s.get('run-7'));
      const runs = yield* Effect.flatMap(Store, s => s.list());
      const pull = yield* readSubject(8);
      const filed = (yield* findSubjects({ state: 'open' })).filter(t => t.labels.includes('follow-up'));
      return {
        status: stored?.status,
        runs: runs.map(r => r.id),
        replies: pull.events.flatMap(m => (m.actor === 'agentgraph[bot]' && m.comment ? [m.comment.body] : [])),
        filed: filed.map(t => t.title),
      };
    })
  );

const filedReply = (n: number) => [`${answer.body}\n\n#${n}`];

const ended = async (...turns: Parameters<typeof services>[1]) => {
  const set = setup(...turns);
  await set.run(waiting(set.where));
  land(set.where, '2026-10-16T00:00:25.000Z');
  await syncWithStarts(set.where, set.run, merging, { issue: 7, marked: true });
  return set;
};
const failing = <A, E, R>(effect: Effect.Effect<A, E, R>, fails: (p: Proposal) => boolean) =>
  Effect.updateService(
    effect,
    Subjects,
    wrapRequest(WriteSubject, (payload, _, send) =>
      fails(payload.proposal) ? Effect.fail(new TrackerError({ message: 'down' })) : send
    )
  );
const moveCursor = (eventCursor: string) =>
  Effect.flatMap(Store, s => Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, eventCursor })));
const readPendingKeys = (where: ReturnType<typeof world>) => readPending(where.data, 'run-7');
const readBodies = (where: ReturnType<typeof world>, n: number) =>
  readComments(where, n).map(m => m.comment!.body.split('\n\n⁂')[0]!);
const failed = [{ type: 'end', final: '', ended: 'error', exit: 1 } as const];
const readComments = (where: ReturnType<typeof world>, n: number) =>
  readFileSync(issuePath(where.tracker, n, 'events.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l) as Event)
    .filter(m => m.comment && m.actor === 'agentgraph[bot]');

describe('a plain comment on the pull request of a run', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-16T00:10:00.000Z') }));
  afterEach(() => void vi.useRealTimers());

  it('is answered once by an aside at a human wait, which files the follow-up and links it', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    say(where, inline(asked, '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(specs[0]).toMatchObject({ resume: { id: 'a' }, fork: true });
    expect(await readOutcome(run)).toMatchObject({
      status: 'waiting',
      replies: filedReply(9),
      filed: [followUp.title],
    });
  });

  it('reaches the aside, not a router run, in a graph with a router', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    say(where, inline(asked, '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, routed, { issue: 7, marked: true });
    await syncWithStarts(where, run, routed, { issue: 8, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(await readOutcome(run)).toMatchObject({ runs: ['run-7'], filed: [followUp.title] });
  });

  it('reaches the aside as a review body', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    say(where, { ...comment(8, 'morgan', true, asked, '2026-10-16T00:00:05.000Z'), review: true as const });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(await readOutcome(run)).toMatchObject({ status: 'waiting', filed: [followUp.title] });
  });

  it('sends the run back when the aside asks for a change', async () => {
    const { where, specs, run } = setup(
      [start('f'), reply({ kind: 'back', why: 'make the prefixing consistent' })],
      [start('f'), reply()]
    );
    await run(waiting(where));
    say(where, inline(asked, '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs[1]!.prompt).toMatch(/^the merge step sent this back: make the prefixing consistent/);
  });

  it('is handled when the merge lands in the same quiet window', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    say(where, inline(asked, '2026-10-16T00:00:05.000Z'));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(specs[0]!.prompt).toContain('can no longer change');
    expect(await readOutcome(run)).toEqual({
      status: 'done',
      runs: ['run-7'],
      replies: filedReply(9),
      filed: [followUp.title],
    });
  });

  it('takes the text of an approval that ends the run', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    say(where, {
      issue: 8,
      kind: 'approved',
      actor: 'morgan',
      trusted: true,
      at: '2026-10-16T00:00:05.000Z',
      comment: { id: 'review', author: 'morgan', body: asked, at: '2026-10-16T00:00:05.000Z' },
    });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(await readOutcome(run)).toMatchObject({ status: 'done', filed: [followUp.title] });
  });

  it.each([
    ['an inline comment', inline(asked, '2026-10-16T00:05:00.000Z')],
    ['a review body', { ...comment(8, 'morgan', true, asked, '2026-10-16T00:05:00.000Z'), review: true as const }],
    ['a comment on the issue', comment(7, 'morgan', true, asked, '2026-10-16T00:05:00.000Z')],
  ])('wakes the ended run once when it is %s after the merge', async (_, said) => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    say(where, said);
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(await readOutcome(run)).toMatchObject({ status: 'done', runs: ['run-7'], filed: [followUp.title] });
  });

  it('wakes the ended run of a graph with a router', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, routed, { issue: 7, marked: true });
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, routed, { issue: 8, marked: true });
    await syncWithStarts(where, run, routed, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(await readOutcome(run)).toMatchObject({ status: 'done', runs: ['run-7'], filed: [followUp.title] });
  });

  it('stays silent once when the session proposes nothing', async () => {
    const { where, specs, run } = setup([start('f'), reply()]);
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    say(where, comment(8, 'morgan', true, 'thanks, nice work', '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs).toHaveLength(1);
    expect(await readOutcome(run)).toMatchObject({ status: 'done', replies: [], filed: [] });
    expect(readTrace(where.data, 'run-7').filter(t => 'outcome' in t && t.outcome.kind === 'ask')).toEqual([]);
  });

  it('stays silent once at a human wait when the session proposes nothing', async () => {
    const { where, specs, run } = setup([start('f'), reply()]);
    await run(waiting(where));
    say(where, inline('looks fine', '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs).toHaveLength(1);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({
      status: 'waiting',
      eventCursor: '2026-10-16T00:00:05.000Z',
    });
  });

  it('leaves an /agent comment to the router in a graph with one', async () => {
    const quick = {
      ...routed,
      workflows: {
        ...routed.workflows,
        router: {
          ...routed.workflows.router,
          steps: [{ name: 'route', does: { agent: 'implementor' }, checks: [], tries: 1 }],
        },
      },
    };
    const { where, run } = setup([start('r'), reply()]);
    await run(waiting(where));
    say(where, inline(`/agent ${asked}`, '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, quick, { issue: 7, marked: true });
    const asides = readTrace(where.data, 'run-7').filter(t => 'session' in t && t.session.aside);
    expect(asides).toEqual([]);
    expect((await readOutcome(run)).runs.filter(id => id.startsWith('router-'))).toHaveLength(1);
  });

  it('tries an ended aside again once after it fails', async () => {
    const { where, specs, run } = setup(failed, failed);
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ pendingComments: true });
    const again = services(where, [[start('f'), reply(followUp, answer)]]);
    await syncWithStarts(where, again.run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, again.run, merging, { issue: 7, marked: true });
    expect([specs.length, again.specs.length]).toEqual([2, 1]);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).not.toHaveProperty('pendingComments');
    expect(await readOutcome(run)).toMatchObject({ status: 'done', filed: [followUp.title] });
  });

  it('wakes nothing for the bot or an outsider', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    say(where, { ...comment(8, 'agentgraph[bot]', false, asked, '2026-10-16T00:00:05.000Z'), bot: true });
    say(where, comment(8, 'mallory', false, asked, '2026-10-16T00:00:06.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    say(where, comment(8, 'mallory', false, asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs).toHaveLength(0);
  });

  it('refuses an ungranted kind back to the session and applies only what it may', async () => {
    const { where, specs, run } = setup(
      [start('f'), reply({ kind: 'merge', number: 8, head: 'x' }, answer)],
      [reply(answer)]
    );
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs).toHaveLength(2);
    expect(specs[1]!.prompt).toContain('implement may not propose merge here');
    expect(specs[1]).toMatchObject({ resume: { id: 'f' } });
    expect(await readOutcome(run)).toMatchObject({ replies: [answer.body], filed: [] });
  });

  it('keeps the comment when an issue is refused and posts no reply that claims it', async () => {
    const vague = { ...followUp, body: asked };
    const { where, run } = setup([start('f'), reply(vague, answer)]);
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const before = (await run(Effect.flatMap(Store, s => s.get('run-7'))))!.eventCursor;
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(await readOutcome(run)).toMatchObject({ replies: [], filed: [] });
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({
      eventCursor: before,
      pendingComments: true,
    });
    const applied = readTrace(where.data, 'run-7').filter(t => 'applied' in t);
    expect(applied.map(t => 'applied' in t && t.applied.ok)).toEqual([false]);
  });

  it('answers a distinct comment that shares its time with the cursor and never moves the cursor back', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const before = (await run(Effect.flatMap(Store, s => s.get('run-7'))))!.eventCursor!;
    const m = comment(8, 'morgan', true, asked, before);
    say(where, { ...m, id: 'same-time', comment: { ...m.comment!, id: 'same-time' } });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect((await run(Effect.flatMap(Store, s => s.get('run-7'))))!.eventCursor! >= before).toBe(true);
  });

  it('answers a comment on the issue of an ended run without a pull request', async () => {
    const { where, specs, run } = setup([start('f'), reply(answer)]);
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
          step: 'merge',
          status: 'done',
          eventCursor: '2026-10-16T00:00:02.000Z',
        })
      )
    );
    say(where, comment(7, 'morgan', true, asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('A person said this on #7:');
    expect(specs[0]!.prompt).toContain('The run has ended, so code can no longer change from here.');
  });

  it('picks the run that owns the pull request first and one run for an issue comment', () => {
    const make = (id: string, started: string, branch: string) => ({
      ...begin(flow, { id, subject: makeIssueSubject(7), started }),
      checkout: { branch, base: 'main' },
    });
    const older = make('run-a', '2026-10-16T00:00:01.000Z', 'agentgraph/7');
    const newer = make('run-b', '2026-10-16T00:01:00.000Z', 'agentgraph/7-b');
    const twin = make('run-c', '2026-10-16T00:01:00.000Z', 'agentgraph/7-c');
    const said = (issue: number, at = '2026-10-16T00:02:00.000Z') => comment(issue, 'morgan', true, 'hi', at);
    expect(pickOwnerRun(merging, [older, newer], said(8), 'agentgraph/7')?.id).toBe('run-a');
    expect(pickOwnerRun(merging, [older, newer], said(7))?.id).toBe('run-b');
    expect(pickOwnerRun(merging, [twin, older, newer], said(7))?.id).toBe('run-c');
    expect(pickOwnerRun(merging, [older, newer], said(7, newer.started))?.id).toBe('run-a');
  });

  it('answers through the wait step when the stored step is gone, and traces when nothing can answer', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await run(Effect.flatMap(Store, s => Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, step: 'gone' }))));
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);

    const mute = {
      ...merging,
      workflows: {
        issue: {
          ...flow,
          steps: flow.steps.map(s => (s.name === 'merge' ? (({ back: _back, ...rest }) => rest)(s) : s)),
        },
      },
    };
    say(where, inline('another thing', '2026-10-16T00:06:00.000Z'));
    await syncWithStarts(where, run, mute, { issue: 7, marked: true });
    expect(specs).toHaveLength(1);
    const why = readTrace(where.data, 'run-7').flatMap(t => ('handled' in t && t.handled.why ? [t.handled.why] : []));
    expect(why).toEqual(['no step of issue answers comments']);
  });

  it('buys no session on restart for comments already handled', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const restarted = services(where, [[start('g'), reply(answer)]]);
    await syncWithStarts(where, restarted.run, merging, { issue: 7, marked: true });
    expect([specs.length, restarted.specs.length]).toEqual([1, 0]);
  });

  it('adds a follow-up only to an open follow-up of the same title from the same issue', async () => {
    const { where, run } = await ended();
    const write = (n: number, labels: string, body: string) =>
      writeIssueAt(
        issuePath(where.tracker, n),
        `---\ntitle: ${followUp.title}\nstate: open\nauthor: agentgraph[bot]\nlabels: [${labels}]\n---\n\n${body}\n`
      );
    write(20, '', 'other work');
    write(21, 'follow-up', 'other work\n\nFound while working on #5');
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    say(where, inline('the same again', '2026-10-16T00:06:00.000Z'));
    const again = services(where, [[start('f'), reply(followUp)]]);
    await syncWithStarts(where, again.run, merging, { issue: 7, marked: true });
    expect(readComments(where, 22)).toHaveLength(1);
    expect(() => readComments(where, 20)).toThrow();
    expect(() => readComments(where, 21)).toThrow();
  });

  it('posts no link comment when the step may not comment', async () => {
    const quiet = {
      ...merging,
      agents: { ...merging.agents, implementor: { ...merging.agents.implementor!, returns: ['issue' as const] } },
    };
    const { where, run } = setup([start('f'), reply(followUp)]);
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, quiet, { issue: 7, marked: true });
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, quiet, { issue: 7, marked: true });
    expect(await readOutcome(run)).toMatchObject({ replies: [], filed: [followUp.title] });
  });

  it('refuses a reply that names a comment the aside was not given', async () => {
    const { where, specs, run } = await ended(
      [start('f'), reply({ kind: 'comment', body: 'here', under: 'elsewhere' })],
      [reply(answer)]
    );
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs[1]!.prompt).toContain('elsewhere is not the id of one of these comments');
    expect((await readOutcome(run)).replies).toEqual([answer.body]);
  });

  it('lets only the newest run answer an issue comment, and the run of a branch answer its pull request', async () => {
    const { where, specs, run } = setup([start('g'), reply(answer)], [start('f'), reply(answer)]);
    await run(waiting(where));
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(flow, { id: 'run-9', subject: makeIssueSubject(7), started: '2026-10-16T00:00:02.000Z' }),
          step: 'merge',
          status: 'done',
          checkout: { branch: 'agentgraph/7-b', base: 'main' },
        })
      )
    );
    say(where, comment(7, 'morgan', true, 'on the issue', '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes('on the issue'))).toEqual([true]);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).not.toHaveProperty('seen');
    say(where, inline('on the pull request', '2026-10-16T00:00:06.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes('on the pull request'))).toEqual([false, true]);
    expect(specs[1]).toMatchObject({ resume: { id: 'a' } });
  });

  it('answers a plain comment that shares its time with the waiting cursor', async () => {
    const { where, specs, run } = setup();
    await run(Effect.andThen(waiting(where), moveCursor('2026-10-16T00:00:05.000Z')));
    say(where, inline(asked, '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
  });

  it('refuses a comment after two failed tries and answers a newer comment on its own, past a day', async () => {
    const { where, specs, run } = await ended(failed, failed);
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const tried = readTrace(where.data, 'run-7').filter(t => 'tried' in t);
    expect([tried.length, specs.length, readPendingKeys(where)]).toEqual([2, 4, []]);
    expect(readBodies(where, 8)).toEqual([
      expect.stringMatching(
        /^agentgraph did not answer this: SessionStop: .* Stopped after two tries\. A new comment tries again\.$/
      ),
    ]);
    vi.setSystemTime(Date.parse('2026-10-17T03:00:00.000Z'));
    say(where, inline('one more thing', '2026-10-17T02:00:00.000Z'));
    const again = services(where, [[start('f'), reply(answer)]]);
    await takeStarts(where, run, merging);
    await again.run(
      Effect.updateService(syncIssue(merging, { issue: 7, marked: true }), Subjects, s => ({
        ...s,
        events: (_, columns) => s.events('2026-10-17T01:00:00.000Z', columns),
      }))
    );
    expect(again.specs.map(s => [s.prompt.includes(asked), s.prompt.includes('one more thing')])).toEqual([
      [false, true],
    ]);
  });

  it('posts once when the engine stopped after a reply landed but before it was recorded', async () => {
    const { where, run } = await ended();
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const path = join(where.data, 'run-7', 'trace.jsonl');
    writeFileSync(
      path,
      readFileSync(path, 'utf8')
        .split('\n')
        .filter(l => !l.includes('"applied"') && !l.includes('"handled"'))
        .join('\n')
    );
    await run(
      Effect.flatMap(Store, s =>
        Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, eventCursor: '2026-10-16T00:00:25.000Z' }))
      )
    );
    const again = services(where, [[start('f'), reply(followUp, answer)]]);
    await syncWithStarts(where, again.run, merging, { issue: 7, marked: true });
    expect(await readOutcome(run)).toMatchObject({ replies: filedReply(9), filed: [followUp.title] });
  });

  it('keeps the comment when a reply fails, also when the aside goes back', async () => {
    const { where, specs, run } = setup([start('f'), reply({ kind: 'back', why: 'redo' }, answer)]);
    await run(waiting(where));
    say(where, inline(asked, '2026-10-16T00:00:05.000Z'));
    await takeStarts(where, run, merging);
    await run(failing(syncIssue(merging, { issue: 7, marked: true }), p => p.kind === 'comment'));
    expect(specs).toHaveLength(1);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ step: 'merge', status: 'waiting' });
    expect(readPendingKeys(where)).toEqual(['8:r-2026-10-16T00:00:05.000Z']);
  });

  it('keeps plain remarks when an approval moves the run to another live step', async () => {
    const steps = [
      ...flow.steps.slice(0, -1),
      { name: 'review', does: { wait: 'human' as const }, checks: [], tries: 1, back: { to: 'implement' } },
      flow.steps.at(-1)!,
    ];
    const twice = { ...merging, workflows: { issue: { ...flow, steps } } };
    const { where, specs, run } = setup([start('f'), reply(answer)]);
    await run(
      Effect.andThen(
        waiting(where),
        Effect.flatMap(Store, s => Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, step: 'review' })))
      )
    );
    say(where, inline(asked, '2026-10-16T00:00:05.000Z'));
    say(where, {
      issue: 8,
      kind: 'approved',
      actor: 'morgan',
      trusted: true,
      at: '2026-10-16T00:00:06.000Z',
      comment: { id: 'ok', author: 'morgan', body: '', at: '2026-10-16T00:00:06.000Z' },
    });
    await syncWithStarts(where, run, twice, { issue: 7, marked: true });
    const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
    expect([stored!.step, readPendingKeys(where)]).toEqual(['merge', ['8:r-2026-10-16T00:00:05.000Z']]);
    await syncWithStarts(where, run, twice, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
  });

  it('leaves a comment after the end of a run whose workflow has no wait to nobody', async () => {
    const { where, specs, run } = await ended();
    const bare = { ...merging, workflows: { issue: { ...flow, steps: flow.steps.slice(0, -1) } } };
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, bare, { issue: 7, marked: true });
    expect(specs).toHaveLength(0);
    const kept = readTrace(where.data, 'run-7').filter(t => 'handled' in t || 'owned' in t);
    expect(JSON.stringify(kept)).not.toContain('2026-10-16T00:05:00.000Z');
  });

  it('does not abort a scan on a waiting run whose step is gone', async () => {
    const { where, run } = setup();
    await run(waiting(where));
    await run(Effect.flatMap(Store, s => Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, step: 'gone' }))));
    await expect(syncWithStarts(where, run, merging, { issue: 7, marked: true })).resolves.toBeDefined();
  });

  it('ignores remarks older than a day on an ended run', async () => {
    const { where, specs, run } = await ended();
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    vi.setSystemTime(Date.parse('2026-10-17T00:06:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs).toHaveLength(0);
  });

  it('posts a landed reply once when the other comment of a failed aside is deleted before the retry', async () => {
    const one = '2026-10-16T00:05:00.000Z';
    const two = '2026-10-16T00:05:01.000Z';
    const a = { kind: 'comment', body: 'A', under: `8:${one}` };
    const b = { kind: 'comment', body: 'B', under: `8:${two}` };
    const { where, run } = await ended([start('f'), reply(a, b)]);
    say(where, comment(8, 'morgan', true, 'first', one));
    say(where, comment(8, 'morgan', true, 'second', two));
    await takeStarts(where, run, merging);
    await run(failing(syncIssue(merging, { issue: 7, marked: true }), p => p.kind === 'comment' && p.body === 'B'));
    const path = issuePath(where.tracker, 8, 'events.jsonl');
    writeFileSync(
      path,
      readFileSync(path, 'utf8')
        .split('\n')
        .filter(l => !l.includes('"second"'))
        .join('\n')
    );
    await takeStarts(where, run, merging);
    await services(where, [[start('g'), reply(a)]]).run(syncIssue(merging, { issue: 7, marked: true }));
    expect(readBodies(where, 8)).toEqual(['A']);
    expect(readPendingKeys(where)).toEqual([]);
  });

  it('answers an issue comment through the waiting run when a newer run on the issue cannot answer', async () => {
    const triage = { ...flow, name: 'triage', steps: flow.steps.slice(0, -1) };
    const both = { ...merging, workflows: { issue: flow, triage } };
    const { where, specs, run } = setup([start('f'), reply(answer)]);
    await run(waiting(where));
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(triage, { id: 'run-9', subject: makeIssueSubject(7), started: '2026-10-16T00:00:02.000Z' }),
          status: 'done',
        })
      )
    );
    say(where, comment(7, 'morgan', true, 'on the issue', '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, both, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes('on the issue'))).toEqual([true]);
  });

  it('leaves a plain comment next to an approval for the aside when the work step enters the wait', async () => {
    const { where, run } = setup([start('f'), wrote('hello.txt', 'hello\n'), reply(push)]);
    pullRequest(where);
    const speak = () => {
      say(where, inline(asked, '2026-10-16T00:00:05.000Z'));
      say(where, {
        issue: 8,
        kind: 'approved',
        actor: 'morgan',
        trusted: true,
        at: '2026-10-16T00:00:06.000Z',
        comment: { id: 'ok', author: 'morgan', body: '', at: '2026-10-16T00:00:06.000Z' },
      });
    };
    const begun = begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' });
    const done = await run(
      Effect.updateService(runSteps(flow, begun, merging), Session, s => ({
        open: (spec: Parameters<typeof s.open>[0]) => (speak(), s.open(spec)),
      }))
    );
    await takeStarts(where, run, merging);
    expect([done.status, readPendingKeys(where)]).toEqual(['waiting', ['8:r-2026-10-16T00:00:05.000Z']]);
    const later = services(where, [[start('g'), reply(answer)]]);
    await syncWithStarts(where, later.run, merging, { issue: 7, marked: true });
    expect(later.specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(await later.run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ status: 'done' });
  });

  it('moves the run on an approval to another live step and still answers the note written with it', async () => {
    const steps = [
      ...flow.steps.slice(0, -1),
      { name: 'review', does: { wait: 'human' as const }, checks: [], tries: 1, back: { to: 'implement' } },
      flow.steps.at(-1)!,
    ];
    const twice = { ...merging, workflows: { issue: { ...flow, steps } } };
    const { where, specs, run } = setup([start('f'), reply(answer)]);
    await run(
      Effect.andThen(
        waiting(where),
        Effect.flatMap(Store, s => Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, step: 'review' })))
      )
    );
    say(where, {
      issue: 8,
      kind: 'approved',
      actor: 'morgan',
      trusted: true,
      at: '2026-10-16T00:00:06.000Z',
      comment: { id: 'ok', author: 'morgan', body: 'ship it, but why the greeting?', at: '2026-10-16T00:00:06.000Z' },
    });
    await syncWithStarts(where, run, twice, { issue: 7, marked: true });
    await syncWithStarts(where, run, twice, { issue: 7, marked: true });
    expect(await readOutcome(run)).toMatchObject({ status: 'waiting', replies: [answer.body] });
    expect((await run(Effect.flatMap(Store, s => s.get('run-7'))))!.step).toBe('merge');
    expect(specs.map(s => s.prompt.includes('why the greeting?'))).toEqual([true]);
  });

  it.each([7, 8])('traces a plain question on #%i at a wait that nothing can answer and keeps waiting', async on => {
    const still = {
      ...merging,
      workflows: {
        issue: {
          ...flow,
          steps: flow.steps.map(s => (s.name === 'merge' ? (({ back: _back, ...rest }) => rest)(s) : s)),
        },
      },
    };
    const where = world();
    if (on === 8) pullRequest(where);
    const { specs, run } = services(where, [[start('f'), reply(answer)]]);
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(still.workflows.issue, {
            id: 'run-7',
            subject: makeIssueSubject(7),
            started: '2026-10-16T00:00:01.000Z',
          }),
          step: 'merge',
          status: 'waiting',
        })
      )
    );
    say(where, comment(on, 'morgan', true, 'why the greeting?', '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, still, { issue: 7, marked: true });
    await syncWithStarts(where, run, still, { issue: 7, marked: true });
    expect(specs).toEqual([]);
    expect(readTrace(where.data, 'run-7').flatMap(t => ('handled' in t ? [t.handled] : []))).toEqual([
      { events: [`${on}:2026-10-16T00:00:05.000Z`], why: 'no step of issue answers comments' },
    ]);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toEqual(
      expect.objectContaining({ step: 'merge', status: 'waiting' })
    );
    expect((await run(Effect.flatMap(Store, s => s.get('run-7'))))!.waiting).toBeUndefined();
  });

  it.each(['ended', 'waiting'])(
    'refuses the comments with the limit text and buys no session once the %s run spent its usd-per-run limit',
    async state => {
      const turns = [start('f'), { type: 'usage', input: 1, output: 1, usd: 0.5 } as const, reply(answer)];
      const { where, specs, run } = state === 'ended' ? await ended(turns) : setup(turns);
      if (state === 'waiting') await run(waiting(where));
      say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
      await syncWithStarts(where, run, merging, { issue: 7, marked: true });
      const limit = 'agent:usd-per-run:0.4';
      writeIssueAt(
        issuePath(where.tracker, 7),
        `---\ntitle: Add a greeting\nstate: open\nauthor: morgan\nlabels: [${limit}]\n---\n\nAdd hello.txt.\n`
      );
      say(where, {
        issue: 7,
        kind: 'label',
        label: limit,
        actor: 'morgan',
        trusted: true,
        at: '2026-10-16T00:05:30.000Z',
      });
      const before = await run(Effect.flatMap(Store, s => s.get('run-7')));
      say(where, inline('one more thing', '2026-10-16T00:06:00.000Z'));
      await syncWithStarts(where, run, merging, { issue: 7, marked: true });
      await syncWithStarts(where, run, merging, { issue: 7, marked: true });
      say(where, comment(7, 'morgan', true, 'and this', '2026-10-16T00:07:00.000Z'));
      await syncWithStarts(where, run, merging, { issue: 7, marked: true });
      await syncWithStarts(where, run, merging, { issue: 7, marked: true });
      expect(specs).toHaveLength(1);
      const lines = readTrace(where.data, 'run-7');
      expect(
        lines.filter(t => 'outcome' in t && t.outcome.kind === 'ask' && !/Catch-up/.test(t.outcome.question ?? ''))
      ).toEqual([]);
      expect(lines.flatMap(t => ('handled' in t && t.handled.why ? [t.handled.why] : []))).toEqual([
        expect.stringContaining('Spent $0.50 of the $0.4 usd-per-run limit'),
        expect.stringContaining('Spent $0.50 of the $0.4 usd-per-run limit'),
      ]);
      const after = await run(Effect.flatMap(Store, s => s.get('run-7')));
      expect([after!.step, after!.status, after!.waiting]).toEqual([before!.step, before!.status, before!.waiting]);
      const refusals = [...readComments(where, 8), ...readComments(where, 7)].flatMap(m =>
        m.comment!.body.startsWith('agentgraph') ? [[m.issue, m.comment!.under, m.comment!.body]] : []
      );
      expect(refusals).toEqual([
        [8, 'r-2026-10-16T00:06:00.000Z', expect.stringContaining('agent:usd-per-run')],
        [7, undefined, expect.stringContaining('agent:usd-per-run')],
      ]);
      expect(refusals.map(r => r[2])).toEqual(
        Array(2).fill(
          expect.stringMatching(/^agentgraph did not answer this: Spent \$0\.50 of the \$0\.4 usd-per-run limit/)
        )
      );
      expect((await readOutcome(run)).replies.filter(b => !b.startsWith('agentgraph'))).toEqual([answer.body]);
    }
  );

  it.each(['', '/agent '])(
    'refuses the comment %j with the limit text when its aside spends past usd-per-run',
    async prefix => {
      const turns = [start('f'), { type: 'usage', input: 1, output: 1, usd: 0.5 } as const, reply(answer)];
      const { where, specs, run } = setup(turns);
      await run(waiting(where));
      const limit = 'agent:usd-per-run:0.4';
      writeIssueAt(
        issuePath(where.tracker, 7),
        `---\ntitle: Add a greeting\nstate: open\nauthor: morgan\nlabels: [${limit}]\n---\n\nAdd hello.txt.\n`
      );
      say(where, { issue: 7, kind: 'label', label: limit, actor: 'morgan', trusted: true, at: '2026-10-16T00:04:00Z' });
      say(where, inline(`${prefix}${asked}`, '2026-10-16T00:05:00.000Z'));
      for (const minutes of [0, 30, 60]) {
        await takeStarts(where, run, merging);
        await run(
          Effect.andThen(
            Effect.sync(() => vi.setSystemTime(Date.parse('2026-10-16T00:10:00.000Z') + minutes * 60_000)),
            syncIssue(merging, { issue: 7, marked: true })
          )
        );
      }
      const lines = readTrace(where.data, 'run-7');
      const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
      expect([specs.length, stored!.status, stored!.waiting, readPendingKeys(where)]).toEqual([
        1,
        'waiting',
        undefined,
        [],
      ]);
      expect(lines.filter(t => 'outcome' in t && /SessionStop/.test(JSON.stringify(t.outcome)))).toEqual([]);
      expect(readBodies(where, 8)).toEqual([
        expect.stringMatching(/^agentgraph did not answer this: Spent \$0\.50 of the \$0\.4 usd-per-run limit/),
      ]);
    }
  );

  const first = '2026-10-16T00:00:05.000Z';
  const edited = { ...inline('the 0x prefix, edited', first), at: '2026-10-16T00:00:08.000Z' };
  const followed = {
    ...inline('and the helpers too', '2026-10-16T00:00:06.000Z'),
    comment: { ...inline('and the helpers too', '2026-10-16T00:00:06.000Z').comment!, under: `r-${first}` },
  };
  it.each([
    ['an answered line comment', [], '2026-10-16T00:00:06.000Z', '2026-10-16T00:00:06.000Z', []],
    [
      'an edit after the answer',
      [{ ...edited, comment: { ...edited.comment!, edited: edited.at } }],
      '2026-10-16T00:00:06.000Z',
      '2026-10-16T00:00:06.000Z',
      ['edited'],
    ],
    [
      'an unseen reply in the thread and a late trace line',
      [followed],
      '2026-10-16T00:00:07.000Z',
      '2026-10-16T00:00:09.000Z',
      ['helpers too'],
    ],
    ['an answer with no post time', [], undefined, '2026-10-16T00:00:06.000Z', [asked]],
  ] as const)('reads %s on a run that answered before it kept a ledger', async (_, more, posted, traced, given) => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    const said = inline(asked, first);
    say(where, said);
    for (const m of more) say(where, m);
    const reply = { kind: 'comment', body: 'Made it consistent.', under: `r-${first}` } as const;
    await run(
      Effect.flatMap(Store, s =>
        Effect.andThen(
          s.trace(
            'run-7',
            { at: '2026-10-16T00:00:05.500Z', step: 'implement', event: said },
            {
              at: traced,
              step: 'implement',
              applied: { proposal: reply, ok: true, id: 'bot-1', ...(posted && { at: posted }) },
            }
          ),
          moveCursor('2026-10-16T00:00:09.000Z')
        )
      )
    );
    await takeStarts(where, run, merging);
    await run(
      Effect.updateService(syncIssue(merging, { issue: 7, marked: true }), Subjects, s => ({
        ...s,
        events: (_, columns) => s.events('', columns),
      }))
    );
    expect(specs.map(p => given.filter(g => p.prompt.includes(g)))).toEqual(given.length ? [given] : []);
  });

  it('refuses a comment at a wait after two failed asides and keeps the run waiting', async () => {
    const { where, specs, run } = setup(failed);
    await run(waiting(where));
    say(where, inline(asked, '2026-10-16T00:00:05.000Z'));
    for (const minutes of [0, 0, 30, 60]) {
      await takeStarts(where, run, merging);
      await run(
        Effect.andThen(
          Effect.sync(() => vi.setSystemTime(Date.parse('2026-10-16T00:10:00.000Z') + minutes * 60_000)),
          syncIssue(merging, { issue: 7, marked: true })
        )
      );
    }
    const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
    expect([specs.length, stored!.status, stored!.waiting, readPendingKeys(where)]).toEqual([
      4,
      'waiting',
      undefined,
      [],
    ]);
    expect(
      readComments(where, 8).map(m => [m.comment!.under, m.comment!.body.includes('Stopped after two tries')])
    ).toEqual([['r-2026-10-16T00:00:05.000Z', true]]);
  });

  it('retries the comments of a failed aside and leaves a newer comment to the next aside', async () => {
    const { where, specs, run } = setup(failed, [start('f'), reply()], [start('g'), reply()]);
    await run(waiting(where));
    say(where, inline('first A', '2026-10-16T00:00:05.000Z'));
    say(where, inline('then B', '2026-10-16T00:00:06.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    say(where, inline('later C', '2026-10-16T00:00:07.000Z'));
    await takeStarts(where, run, merging);
    await run(
      Effect.updateService(syncIssue(merging, { issue: 7, marked: true }), Subjects, s => ({
        ...s,
        events: (_, columns) => s.events('2026-10-16T00:00:05.500Z', columns),
      }))
    );
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const said = specs.map(p => p.prompt.split('A person said this')[1]!.split('This checkout is')[0]!);
    expect([...new Set(said.map(p => ['first A', 'then B', 'later C'].filter(t => p.includes(t)).join()))]).toEqual([
      'first A,then B',
      'later C',
    ]);
    expect(readTrace(where.data, 'run-7').flatMap(t => ('handled' in t ? [t.handled.events] : []))).toEqual([
      ['8:r-2026-10-16T00:00:05.000Z', '8:r-2026-10-16T00:00:06.000Z'],
      ['8:r-2026-10-16T00:00:07.000Z'],
    ]);
  });

  it('posts the pause notice of a step that keeps failing on the engine once across timer retries and unrelated labels', async () => {
    const where = world();
    const { run } = services(where, []);
    const dying = (minutes: number) =>
      Effect.andThen(
        Effect.sync(() => {
          const now = Date.parse('2026-10-16T00:10:00.000Z') + minutes * 60_000;
          vi.setSystemTime(now);
          if (minutes > 0)
            say(where, {
              issue: 7,
              kind: 'label',
              label: `note-${minutes}`,
              actor: 'morgan',
              trusted: true,
              at: new Date(now - 60_000).toISOString(),
            });
        }),
        Effect.updateService(syncIssue(merging, { issue: 7, marked: true }), Session, () => ({
          open: () => Stream.die(new Error('spawn E2BIG')),
        }))
      );
    for (const minutes of [0, 11, 32, 73, 154]) await run(dying(minutes));
    const id = (await run(Effect.flatMap(Store, s => s.list())))[0]!.id;
    const trace = readTrace(where.data, id);
    const retries = trace.filter(
      t => 'outcome' in t && t.outcome.kind === 'answer' && /engine error/.test(t.outcome.text)
    );
    const notices = readComments(where, 7).filter(m => m.comment!.body.includes('Paused on an agentgraph problem'));
    expect([retries.length >= 2, notices.length]).toEqual([true, 1]);
  });

  it('answers a comment said just before its pull request closed without a merge, and ends the run', async () => {
    const { where, specs, run } = setup([start('f'), reply(answer)]);
    await run(waiting(where));
    say(where, inline(asked, '2026-10-16T00:00:05.000Z'));
    writeIssueAt(
      issuePath(where.tracker, 8),
      '---\ntitle: Add hello\nstate: closed\nauthor: agentgraph[bot]\n---\n\nCloses #7\n'
    );
    say(where, { issue: 8, kind: 'closed', actor: 'morgan', trusted: true, at: '2026-10-16T00:00:06.000Z' });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(await readOutcome(run)).toMatchObject({ status: 'stopped', replies: [answer.body] });
  });

  it('posts each reply where the comment it names was said, on the issue and on the pull request', async () => {
    const onIssue = '2026-10-16T00:00:05.000Z';
    const onPull = '2026-10-16T00:00:06.000Z';
    const { where, run } = setup([
      start('f'),
      reply(
        { kind: 'comment', body: 'issue answer', under: `7:${onIssue}` },
        { kind: 'comment', body: 'PR answer', under: `8:${onPull}` }
      ),
    ]);
    await run(waiting(where));
    say(where, comment(7, 'morgan', true, 'why on the issue?', onIssue));
    say(where, comment(8, 'morgan', true, 'why on the pull request?', onPull));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const bodies = (n: number) => readComments(where, n).map(m => m.comment!.body.split('\n')[0]);
    expect([bodies(7), bodies(8)]).toEqual([['issue answer'], ['PR answer']]);
  });

  it('posts each reply once when only the comment whose reply failed is tried again', async () => {
    const one = '2026-10-16T00:05:00.000Z';
    const two = '2026-10-16T00:05:01.000Z';
    const a = { kind: 'comment', body: 'A', under: `8:${one}` };
    const b = { kind: 'comment', body: 'B', under: `8:${two}` };
    const { where, run } = await ended([start('f'), reply(a, b)]);
    say(where, comment(8, 'morgan', true, 'first', one));
    say(where, comment(8, 'morgan', true, 'second', two));
    await takeStarts(where, run, merging);
    await run(failing(syncIssue(merging, { issue: 7, marked: true }), p => p.kind === 'comment' && p.body === 'B'));
    await takeStarts(where, run, merging);
    await services(where, [[start('g'), reply(b)]]).run(syncIssue(merging, { issue: 7, marked: true }));
    expect(readComments(where, 8).map(m => m.comment!.body.split('\n')[0])).toEqual(['A', 'B']);
  });

  it('posts the link of a follow-up where the comment that asked for it was said', async () => {
    const thanks = '2026-10-16T00:00:05.000Z';
    const wanted = '2026-10-16T00:00:06.000Z';
    const { where, run } = setup([start('f'), reply({ ...followUp, under: `8:${wanted}` })]);
    await run(waiting(where));
    say(where, comment(7, 'morgan', true, 'Thanks!', thanks));
    say(where, comment(8, 'morgan', true, 'Please file a follow-up to document retries', wanted));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const bodies = (n: number) => readComments(where, n).map(m => m.comment!.body.split('\n')[0]);
    expect([bodies(7), bodies(8)]).toEqual([[], ['#9']]);
  });

  it('posts two replies in one line thread once each when one write failed', async () => {
    const one = '2026-10-16T00:05:00.000Z';
    const two = '2026-10-16T00:05:01.000Z';
    const a = { kind: 'comment', body: 'A', under: `8:r-${one}` };
    const b = { kind: 'comment', body: 'B', under: `8:r-${two}` };
    const { where, specs, run } = await ended([start('f'), reply({ ...a, under: `r-${one}` }, b)], [reply(a, b)]);
    say(where, inline('first', one));
    const second = inline('second', two);
    say(where, { ...second, comment: { ...second.comment!, under: `r-${one}` } });
    await takeStarts(where, run, merging);
    await run(failing(syncIssue(merging, { issue: 7, marked: true }), p => p.kind === 'comment' && p.body === 'B'));
    expect(specs[0]!.prompt).not.toContain(`id r-${one}`);
    expect(specs[1]!.prompt).toContain(`r-${one} is not the id of one of these comments`);
    await takeStarts(where, run, merging);
    await services(where, [[start('g'), reply(b)]]).run(syncIssue(merging, { issue: 7, marked: true }));
    expect(readComments(where, 8).map(m => [m.comment!.body.split('\n')[0], m.comment!.under])).toEqual([
      ['A', `r-${one}`],
      ['B', `r-${one}`],
    ]);
  });

  it('files a follow-up once when a retry rephrases its title after the link failed', async () => {
    const one = '2026-10-16T00:05:00.000Z';
    const { where, run } = await ended([start('f'), reply({ ...followUp, under: `8:r-${one}` })]);
    say(where, inline(asked, one));
    await takeStarts(where, run, merging);
    await run(failing(syncIssue(merging, { issue: 7, marked: true }), p => p.kind === 'comment'));
    await takeStarts(where, run, merging);
    await services(where, [
      [start('g'), reply({ ...followUp, title: 'Explain 0x prefixing', under: `8:r-${one}` })],
    ]).run(syncIssue(merging, { issue: 7, marked: true }));
    expect(await readOutcome(run)).toMatchObject({ filed: [followUp.title], replies: ['#9'] });
  });
  it('answers only the comments of a failed aside that are still there and closes a deleted one as gone', async () => {
    const { where, specs, run } = setup([start('f'), reply(answer)]);
    await run(waiting(where));
    say(where, inline('first A', '2026-10-16T00:00:05.000Z'));
    say(where, inline('then B', '2026-10-16T00:00:06.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const path = issuePath(where.tracker, 8, 'events.jsonl');
    writeFileSync(
      path,
      readFileSync(path, 'utf8')
        .split('\n')
        .filter(l => !l.includes('then B'))
        .join('\n')
    );
    const again = services(where, [[start('g'), reply(answer)]]);
    await syncWithStarts(where, again.run, merging, { issue: 7, marked: true });
    const said = [...specs, ...again.specs].flatMap(
      p => p.prompt.split('A person said this')[1]?.split('This checkout')[0] ?? []
    );
    expect([said[0]!, said.at(-1)!].map(p => [p.includes('first A'), p.includes('then B')])).toEqual([
      [true, true],
      [true, false],
    ]);
    expect(readTrace(where.data, 'run-7').flatMap(t => ('handled' in t ? [t.handled] : []))).toEqual([
      { events: ['8:2026-10-16T00:00:06.000Z'], why: 'gone' },
      { events: ['8:2026-10-16T00:00:05.000Z'] },
    ]);
  });

  it('refuses a comment that keeps failing and answers a newer comment without it', async () => {
    const { where, specs, run } = await ended(failed, failed, [start('h'), reply(answer)]);
    say(where, inline('first A', '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    say(where, inline('then B', '2026-10-16T00:06:00.000Z'));
    await takeStarts(where, run, merging);
    const sync = syncIssue(merging, { issue: 7, marked: true });
    await run(Effect.andThen(sync, sync));
    const said = specs.map(p => p.prompt.split('A person said this')[1]!.split('This checkout is')[0]!);
    expect([...new Set(said.map(p => ['first A', 'then B'].filter(t => p.includes(t)).join()))]).toEqual([
      'first A',
      'first A,then B',
      'then B',
    ]);
    expect(readComments(where, 8).map(m => [m.comment!.under, m.comment!.body.split('\n')[0]])).toEqual([
      ['r-2026-10-16T00:05:00.000Z', expect.stringContaining('Stopped after two tries')],
      ['r-2026-10-16T00:06:00.000Z', answer.body],
    ]);
    expect(readPendingKeys(where)).toEqual([]);
  });

  it('lets one run answer a comment when an older ended run on the issue cannot answer it', async () => {
    const mute = {
      ...flow,
      name: 'mute',
      steps: flow.steps.map(s => (s.name === 'merge' ? (({ back: _back, ...rest }) => rest)(s) : s)),
    };
    const both = { ...merging, workflows: { issue: flow, mute } };
    const { where, specs, run } = setup([start('f'), reply(answer)]);
    await run(waiting(where));
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(mute, { id: 'run-5', subject: makeIssueSubject(7), started: '2026-10-16T00:00:00.500Z' }),
          step: 'gone',
          status: 'done',
          ended: '2026-10-16T00:00:00.900Z',
        })
      )
    );
    say(where, comment(7, 'morgan', true, 'on the issue', '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, both, { issue: 7, marked: true });
    await syncWithStarts(where, run, both, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes('on the issue'))).toEqual([true]);
    expect(readComments(where, 7).map(m => m.comment!.body.split('\n')[0])).toEqual([answer.body]);
    expect(readTrace(where.data, 'run-5').filter(t => 'handled' in t || 'owned' in t)).toEqual([]);
  });

  it('posts one refusal for a comment stopped after two tries and one for a newer refused comment', async () => {
    const mute = {
      ...merging,
      workflows: {
        issue: {
          ...flow,
          steps: flow.steps.map(s => (s.name === 'merge' ? (({ back: _back, ...rest }) => rest)(s) : s)),
        },
      },
    };
    const { where, run } = await ended(failed, failed);
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    for (let i = 0; i < 3; i++) await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    say(where, inline('one more thing', '2026-10-16T00:06:00.000Z'));
    await syncWithStarts(where, run, mute, { issue: 7, marked: true });
    await syncWithStarts(where, run, mute, { issue: 7, marked: true });
    const refusals = readComments(where, 8).flatMap(m =>
      m.comment!.body.startsWith('agentgraph did not answer this') ? [m.comment!.body] : []
    );
    expect(refusals).toEqual([
      expect.stringContaining('Stopped after two tries'),
      expect.stringContaining('no step of issue answers comments'),
    ]);
  });

  it('keeps a refused comment pending until its refusal is posted', async () => {
    const mute = {
      ...merging,
      workflows: {
        issue: {
          ...flow,
          steps: flow.steps.map(s => (s.name === 'merge' ? (({ back: _back, ...rest }) => rest)(s) : s)),
        },
      },
    };
    const { where, run } = await ended();
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    const handled = () =>
      readTrace(where.data, 'run-7').filter(t => 'handled' in t && JSON.stringify(t).includes('00:05:00')).length;
    await takeStarts(where, run, mute);
    await run(failing(syncIssue(mute, { issue: 7, marked: true }), p => p.kind === 'comment'));
    expect([handled(), readComments(where, 8).length]).toEqual([0, 0]);
    await syncWithStarts(where, run, mute, { issue: 7, marked: true });
    await syncWithStarts(where, run, mute, { issue: 7, marked: true });
    expect([handled(), readComments(where, 8).length]).toEqual([1, 1]);
  });

  it('joins two replies to one comment and posts them once across a retry that reverses them', async () => {
    const one = '2026-10-16T00:05:00.000Z';
    const a = { kind: 'comment', body: 'A', under: `8:${one}` };
    const b = { kind: 'comment', body: 'B', under: `8:${one}` };
    const { where, run } = await ended([start('f'), reply(a, b)]);
    say(where, comment(8, 'morgan', true, 'first', one));
    let down = true;
    await takeStarts(where, run, merging);
    await run(failing(syncIssue(merging, { issue: 7, marked: true }), () => down));
    down = false;
    await takeStarts(where, run, merging);
    await services(where, [[start('g'), reply(b, a)]]).run(syncIssue(merging, { issue: 7, marked: true }));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(readBodies(where, 8)).toEqual(['B\n\nA']);
  });

  it('posts each reply on its own subject when an issue comment and a pull request comment share an id', async () => {
    const same = '2026-10-16T00:00:05.000Z';
    const { where, run } = setup([
      start('f'),
      reply(
        { kind: 'comment', body: 'issue answer', under: `7:${same}` },
        { kind: 'comment', body: 'PR answer', under: `8:${same}` }
      ),
    ]);
    await run(waiting(where));
    say(where, comment(7, 'morgan', true, 'why on the issue?', same));
    say(where, comment(8, 'morgan', true, 'why on the pull request?', same));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const bodies = (n: number) => readComments(where, n).map(m => m.comment!.body.split('\n')[0]);
    expect([bodies(7), bodies(8)]).toEqual([['issue answer'], ['PR answer']]);
  });

  it('answers a review that requests changes at the time of the waiting cursor', async () => {
    const { where, specs, run } = setup();
    await run(Effect.andThen(waiting(where), moveCursor('2026-10-16T00:00:05.000Z')));
    say(where, { ...comment(8, 'morgan', true, asked, '2026-10-16T00:00:05.000Z'), kind: 'changes_requested' });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
    expect([specs.some(s => s.prompt.includes(asked)), stored!.step]).toEqual([true, 'merge']);
  });

  it('answers a comment said while a step ran, when the run ends without a wait', async () => {
    const bare = { ...merging, workflows: { issue: { ...flow, steps: flow.steps.slice(0, -1) } } };
    const { where, run } = setup([start('f'), wrote('hello.txt', 'hello\n'), reply(push)]);
    pullRequest(where);
    const begun = begin(bare.workflows.issue, {
      id: 'run-7',
      subject: makeIssueSubject(7),
      started: '2026-10-16T00:00:01.000Z',
    });
    const done = await run(
      Effect.updateService(runSteps(bare.workflows.issue, begun, bare), Session, s => ({
        open: (spec: Parameters<typeof s.open>[0]) => (
          say(where, comment(7, 'morgan', true, asked, '2026-10-16T00:00:05.000Z')),
          s.open(spec)
        ),
      }))
    );
    expect(done.status).toBe('done');
    const later = services(where, [[start('g'), reply(answer)]]);
    await syncWithStarts(where, later.run, bare, { issue: 7, marked: true });
    await syncWithStarts(where, later.run, bare, { issue: 7, marked: true });
    expect(later.specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(readComments(where, 7).map(m => m.comment!.body.split('\n')[0])).toContain(answer.body);
  });

  it('keeps the follow-up link in the one reply to its comment when a sibling reply is tried again', async () => {
    const one = '2026-10-16T00:05:00.000Z';
    const two = '2026-10-16T00:05:01.000Z';
    const filed = { ...followUp, under: `8:${one}` };
    const a = { kind: 'comment', body: 'A', under: `8:${one}` };
    const b = { kind: 'comment', body: 'B', under: `8:${two}` };
    const { where, run } = await ended([start('f'), reply(filed, a, b)]);
    say(where, comment(8, 'morgan', true, 'first', one));
    say(where, comment(8, 'morgan', true, 'second', two));
    await takeStarts(where, run, merging);
    await run(failing(syncIssue(merging, { issue: 7, marked: true }), p => p.kind === 'comment' && p.body === 'B'));
    await takeStarts(where, run, merging);
    await services(where, [[start('g'), reply(b)]]).run(syncIssue(merging, { issue: 7, marked: true }));
    expect(readBodies(where, 8)).toEqual(['A\n\n#9', 'B']);
    expect(await readOutcome(run)).toMatchObject({ filed: [followUp.title] });
  });

  it('leaves a comment to the older run that owns it when a newer run starts at its time', async () => {
    const at = '2026-10-16T00:05:00.000Z';
    const { where, run } = await ended(failed);
    say(where, comment(7, 'morgan', true, asked, at));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(flow, { id: 'run-9', subject: makeIssueSubject(7), started: at }),
          step: 'merge',
          status: 'done',
          ended: '2026-10-16T00:06:00.000Z',
        })
      )
    );
    await takeStarts(where, run, merging);
    await services(where, [
      [start('g'), reply(answer)],
      [start('h'), reply(answer)],
    ]).run(syncIssue(merging, { issue: 7, marked: true }));
    expect(readBodies(where, 7)).toEqual([answer.body]);
    expect(readTrace(where.data, 'run-9').filter(t => 'owned' in t)).toEqual([]);
  });

  it('answers a comment said while a step ran, when the run stops after it', async () => {
    const { where, specs, run } = setup([start('g'), reply(answer)]);
    pullRequest(where);
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
          step: 'implement',
          status: 'waiting',
          waiting: { on: 'engine' },
        })
      )
    );
    say(where, comment(7, 'morgan', true, asked, '2026-10-16T00:00:05.000Z'));
    say(where, { issue: 7, kind: 'closed', actor: 'morgan', trusted: true, at: '2026-10-16T00:00:06.000Z' });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(await readOutcome(run)).toMatchObject({ status: 'stopped' });
    expect(readBodies(where, 7)).toContain(answer.body);
  });

  it('moves the waiting cursor past a refused comment to the newest answered one', async () => {
    const { where, run } = setup(failed);
    await run(waiting(where));
    say(where, inline('first A', '2026-10-16T00:00:05.000Z'));
    for (const minutes of [0, 30, 60]) {
      await takeStarts(where, run, merging);
      await run(
        Effect.andThen(
          Effect.sync(() => vi.setSystemTime(Date.parse('2026-10-16T00:10:00.000Z') + minutes * 60_000)),
          syncIssue(merging, { issue: 7, marked: true })
        )
      );
    }
    for (const [body, at] of [
      ['then B', '2026-10-16T01:20:00.000Z'],
      ['later C', '2026-10-16T01:30:00.000Z'],
    ] as const) {
      say(where, inline(body, at));
      vi.setSystemTime(Date.parse(at) + 600_000);
      await takeStarts(where, run, merging);
      await services(where, [[start('g'), reply(answer)]]).run(syncIssue(merging, { issue: 7, marked: true }));
    }
    const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
    expect([stored!.eventCursor, readPendingKeys(where)]).toEqual(['2026-10-16T01:30:00.000Z', []]);
    expect(readBodies(where, 8).map(b => b.split(':')[0])).toEqual([
      'agentgraph did not answer this',
      answer.body,
      answer.body,
    ]);
  }, 30_000);

  it('posts one reply when the engine stopped after a waiting aside was saved but before it was handled', async () => {
    const { where, run } = setup([start('f'), reply(answer)]);
    await run(waiting(where));
    say(where, inline(asked, '2026-10-16T00:00:05.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const path = join(where.data, 'run-7', 'trace.jsonl');
    writeFileSync(
      path,
      readFileSync(path, 'utf8')
        .split('\n')
        .filter(l => !l.includes('"handled"'))
        .join('\n')
    );
    await takeStarts(where, run, merging);
    await services(where, [[start('g'), reply({ ...answer, body: 'Said again.' })]]).run(
      syncIssue(merging, { issue: 7, marked: true })
    );
    expect(readBodies(where, 8)).toEqual([answer.body]);
    expect(readPendingKeys(where)).toEqual([]);
  });

  it('closes a deleted comment as gone when a stale poll still returns it', async () => {
    const { where, run } = setup(failed);
    await run(waiting(where));
    const gone = inline(asked, '2026-10-16T00:00:05.000Z');
    say(where, gone);
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const path = issuePath(where.tracker, 8, 'events.jsonl');
    writeFileSync(
      path,
      readFileSync(path, 'utf8')
        .split('\n')
        .filter(l => !l.includes(asked))
        .join('\n')
    );
    const again = services(where, [[start('g'), reply(answer)]]);
    await takeStarts(where, run, merging);
    await again.run(
      Effect.updateService(syncIssue(merging, { issue: 7, marked: true }), Subjects, s => ({
        ...s,
        events: (cursor, columns) => Effect.map(s.events(cursor, columns), es => [...es, gone]),
      }))
    );
    expect([again.specs.length, readBodies(where, 8), readPendingKeys(where)]).toEqual([0, [], []]);
    expect(readTrace(where.data, 'run-7').flatMap(t => ('handled' in t ? [t.handled] : []))).toEqual([
      { events: ['8:2026-10-16T00:00:05.000Z'], why: 'gone' },
    ]);
  });

  it('keeps a comment the parked run does not take and answers it once the run waits again', async () => {
    const { where, specs, run } = setup([start('f'), reply(answer)]);
    await run(waiting(where));
    say(where, inline(asked, '2026-10-16T00:00:05.000Z'));
    const park = (waiting?: { on: 'engine' }) =>
      Effect.flatMap(Store, s =>
        Effect.flatMap(s.get('run-7'), r => {
          const { waiting: _waiting, retried: _retried, ...rest } = r!;
          return s.put({ ...rest, ...(waiting && { waiting, retried: true }) });
        })
      );
    await takeStarts(where, run, merging);
    await run(Effect.andThen(park({ on: 'engine' }), syncIssue(merging, { issue: 7, marked: true })));
    expect([specs.length, readPendingKeys(where)]).toEqual([0, ['8:r-2026-10-16T00:00:05.000Z']]);
    await takeStarts(where, run, merging);
    await run(Effect.andThen(park(), syncIssue(merging, { issue: 7, marked: true })));
    expect([specs.length, readBodies(where, 8), readPendingKeys(where)]).toEqual([1, [answer.body], []]);
  });

  it('posts the refusal after two failed tries once, also when its first write failed', async () => {
    const { where, specs, run } = await ended(failed);
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await takeStarts(where, run, merging);
    await run(failing(syncIssue(merging, { issue: 7, marked: true }), p => p.kind === 'comment'));
    expect([readBodies(where, 8), readPendingKeys(where)]).toEqual([[], ['8:r-2026-10-16T00:05:00.000Z']]);
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs).toHaveLength(4);
    expect(readBodies(where, 8)).toEqual([expect.stringContaining('Stopped after two tries')]);
    expect(readPendingKeys(where)).toEqual([]);
  });

  it('posts one refusal under each comment when the engine stopped after the first refusal was posted', async () => {
    const mute = {
      ...merging,
      workflows: {
        issue: {
          ...flow,
          steps: flow.steps.map(s => (s.name === 'merge' ? (({ back: _back, ...rest }) => rest)(s) : s)),
        },
      },
    };
    const { where, run } = await ended();
    say(where, inline('first A', '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, mute, { issue: 7, marked: true });
    const path = join(where.data, 'run-7', 'trace.jsonl');
    writeFileSync(
      path,
      readFileSync(path, 'utf8')
        .split('\n')
        .filter(l => !l.includes('"handled"') && !l.includes('"applied"'))
        .join('\n')
    );
    say(where, inline('then B', '2026-10-16T00:06:00.000Z'));
    await syncWithStarts(where, run, mute, { issue: 7, marked: true });
    await syncWithStarts(where, run, mute, { issue: 7, marked: true });
    expect(readComments(where, 8).map(m => m.comment!.under)).toEqual([
      'r-2026-10-16T00:05:00.000Z',
      'r-2026-10-16T00:06:00.000Z',
    ]);
    expect(readPendingKeys(where)).toEqual([]);
  });

  it('keeps a comment whose refusal failed pending when a newer comment is answered', async () => {
    const one = '2026-10-16T00:05:00.000Z';
    const two = '2026-10-16T00:06:00.000Z';
    const { where, run } = await ended(failed);
    say(where, inline('first A', one));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    say(where, inline('then B', two));
    await takeStarts(where, run, merging);
    await services(where, [[start('g'), reply(answer)]]).run(
      failing(
        syncIssue(merging, { issue: 7, marked: true }),
        p => p.kind === 'comment' && p.body.startsWith('agentgraph')
      )
    );
    expect([readBodies(where, 8), readPendingKeys(where)]).toEqual([[answer.body], [`8:r-${one}`]]);
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(readComments(where, 8).map(m => [m.comment!.under, m.comment!.body.includes('Stopped after two')])).toEqual([
      [`r-${two}`, false],
      [`r-${one}`, true],
    ]);
    expect(readPendingKeys(where)).toEqual([]);
  });

  it('counts no try against a comment whose reply landed and refuses only the failing one under its own thread', async () => {
    const one = '2026-10-16T00:05:00.000Z';
    const two = '2026-10-16T00:05:01.000Z';
    const a = { kind: 'comment', body: 'A', under: `8:r-${one}` };
    const b = { kind: 'comment', body: 'B', under: `8:r-${two}` };
    const { where, run } = await ended([start('f'), reply(a, b)]);
    say(where, inline('first', one));
    say(where, inline('second', two));
    const down = (p: Proposal) => p.kind === 'comment' && p.body === 'B';
    await takeStarts(where, run, merging);
    await run(failing(syncIssue(merging, { issue: 7, marked: true }), down));
    await takeStarts(where, run, merging);
    await services(where, [[start('g'), reply(b)]]).run(failing(syncIssue(merging, { issue: 7, marked: true }), down));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(readComments(where, 8).map(m => [m.comment!.under, m.comment!.body.split('\n')[0]])).toEqual([
      [`r-${one}`, 'A'],
      [`r-${two}`, expect.stringContaining('Stopped after two tries')],
    ]);
    expect(readPendingKeys(where)).toEqual([]);
  });

  it('answers a comment once when a restart in the same poll starts a newer run before it', async () => {
    const { where, run } = await ended(
      [start('f'), reply(answer)],
      [start('i'), reply({ kind: 'ask', question: 'Which file?' })]
    );
    say(where, comment(7, 'morgan', true, '/agent:restart', '2026-10-16T00:05:00.000Z'));
    say(where, comment(7, 'morgan', true, asked, '2026-10-16T00:06:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await run(
      Effect.flatMap(Store, s =>
        Effect.flatMap(s.get('issue-7-20261016000500000'), r => s.put({ ...r!, step: 'merge', status: 'waiting' }))
      )
    );
    const later = services(where, [[start('g'), reply(answer)]]);
    await syncWithStarts(where, later.run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, later.run, merging, { issue: 7, marked: true });
    expect(later.specs).toHaveLength(0);
    expect(readBodies(where, 7).filter(b => b === answer.body)).toHaveLength(1);
  });

  it('leaves a comment edited after a newer run started to the run that was there when it was written', async () => {
    const at = '2026-10-16T00:05:00.000Z';
    const { where, run } = await ended([start('f'), reply(answer)]);
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(flow, { id: 'run-9', subject: makeIssueSubject(7), started: '2026-10-16T00:06:00.000Z' }),
          step: 'merge',
          status: 'waiting',
        })
      )
    );
    const written = comment(7, 'morgan', true, asked, at);
    const edited = '2026-10-16T00:07:00.000Z';
    say(where, { ...written, at: edited, comment: { ...written.comment!, edited } });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const owned = (id: string) => readTrace(where.data, id).filter(t => 'call' in t && t.call.verb === 'answer').length;
    expect([owned('run-7'), owned('run-9'), readBodies(where, 7)]).toEqual([1, 0, [answer.body]]);
  });

  it('answers a comment said while a step ran after the run ended, past a day and past the poll start', async () => {
    const bare = { ...merging, workflows: { issue: { ...flow, steps: flow.steps.slice(0, -1) } } };
    const { where, run } = setup([start('f'), wrote('hello.txt', 'hello\n'), reply(push)]);
    pullRequest(where);
    const begun = begin(bare.workflows.issue, {
      id: 'run-7',
      subject: makeIssueSubject(7),
      started: '2026-10-16T00:00:01.000Z',
    });
    await run(
      Effect.updateService(runSteps(bare.workflows.issue, begun, bare), Session, s => ({
        open: (spec: Parameters<typeof s.open>[0]) => (
          say(where, comment(7, 'morgan', true, asked, '2026-10-16T00:00:05.000Z')),
          s.open(spec)
        ),
      }))
    );
    await takeStarts(where, run, bare);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ pendingComments: true });
    vi.setSystemTime(Date.parse('2026-10-18T00:00:00.000Z'));
    const later = services(where, [[start('g'), reply(answer)]]);
    await takeStarts(where, run, bare);
    await later.run(
      Effect.updateService(syncIssue(bare, { issue: 7, marked: true }), Subjects, s => ({
        ...s,
        events: (_, columns) => s.events('2026-10-17T00:00:00.000Z', columns),
      }))
    );
    expect(later.specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(readBodies(where, 7)).toContain(answer.body);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).not.toHaveProperty('pendingComments');
  });

  it('lets one ended run answer a pull request comment when another ended run is on the pull request itself', async () => {
    const { where, run } = await ended();
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(flow, { id: 'run-9', subject: makeIssueSubject(8), started: '2026-10-16T00:00:02.000Z' }),
          step: 'merge',
          status: 'done',
          ended: '2026-10-16T00:00:30.000Z',
        })
      )
    );
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    const later = services(where, [
      [start('g'), reply(answer)],
      [start('h'), reply(answer)],
    ]);
    await syncWithStarts(where, later.run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, later.run, merging, { issue: 8, marked: true });
    await syncWithStarts(where, later.run, merging);
    expect([later.specs.length, readBodies(where, 8)]).toEqual([1, [answer.body]]);
  });

  it('answers no comment whose refusal landed when the engine stopped before it was handled', async () => {
    const mute = {
      ...merging,
      workflows: {
        issue: {
          ...flow,
          steps: flow.steps.map(s => (s.name === 'merge' ? (({ back: _back, ...rest }) => rest)(s) : s)),
        },
      },
    };
    const { where, specs, run } = await ended();
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, mute, { issue: 7, marked: true });
    const path = join(where.data, 'run-7', 'trace.jsonl');
    writeFileSync(
      path,
      readFileSync(path, 'utf8')
        .split('\n')
        .filter(l => !l.includes('"handled"'))
        .join('\n')
    );
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect([specs.length, readBodies(where, 8).map(b => b.split(':')[0])]).toEqual([
      0,
      ['agentgraph did not answer this'],
    ]);
    expect(readPendingKeys(where)).toEqual([]);
  });

  it('answers a comment an ended run took when reading it back failed, past a day', async () => {
    const { where, run } = await ended();
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await takeStarts(where, run, merging);
    await run(
      Effect.exit(
        Effect.updateService(syncIssue(merging, { issue: 7, marked: true }), Subjects, s => ({
          ...s,
          read: subject =>
            readIssueNumber(subject) === 8 ? Effect.fail(new TrackerError({ message: 'down' })) : s.read(subject),
        }))
      )
    );
    expect(readPendingKeys(where)).toEqual(['8:r-2026-10-16T00:05:00.000Z']);
    vi.setSystemTime(Date.parse('2026-10-18T00:00:00.000Z'));
    const later = services(where, [[start('g'), reply(answer)]]);
    await syncWithStarts(where, later.run, merging, { issue: 7, marked: true });
    expect([later.specs.length, readBodies(where, 8), readPendingKeys(where)]).toEqual([1, [answer.body], []]);
  });

  it('answers a comment written before a run without a wait ended and first seen after an edit', async () => {
    const bare = { ...merging, workflows: { issue: { ...flow, steps: flow.steps.slice(0, -1) } } };
    const { where, specs, run } = setup([start('g'), reply(answer)]);
    pullRequest(where);
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(bare.workflows.issue, {
            id: 'run-7',
            subject: makeIssueSubject(7),
            started: '2026-10-16T00:00:01.000Z',
          }),
          step: 'implement',
          status: 'done',
          ended: '2026-10-16T00:00:20.000Z',
        })
      )
    );
    const written = comment(7, 'morgan', true, asked, '2026-10-16T00:00:05.000Z');
    const edited = '2026-10-16T00:05:00.000Z';
    say(where, { ...written, at: edited, comment: { ...written.comment!, edited } });
    await syncWithStarts(where, run, bare, { issue: 7, marked: true });
    expect([specs.map(s => s.prompt.includes(asked)), readBodies(where, 7)]).toEqual([[true], [answer.body]]);
  });

  it('keeps an ended run marked as having pending comments while its aside runs', async () => {
    const { where } = await ended();
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    const marks: unknown[] = [];
    const later = services(where, [[start('g'), reply(answer)]], () =>
      marks.push(JSON.parse(readFileSync(join(where.data, 'run-7', 'run.json'), 'utf8')).pendingComments)
    );
    await syncWithStarts(where, later.run, merging, { issue: 7, marked: true });
    expect(marks).toEqual([true]);
  });

  it('keeps a comment said while a step ran for later when the step then asks a question', async () => {
    const { where, run } = setup([start('f'), reply({ kind: 'ask', question: 'Which file?' })]);
    pullRequest(where);
    const begun = begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' });
    const asking = await run(
      Effect.updateService(runSteps(flow, begun, merging), Session, s => ({
        open: (spec: Parameters<typeof s.open>[0]) => (
          say(where, comment(7, 'morgan', true, asked, '2026-10-16T00:00:05.000Z')),
          s.open(spec)
        ),
      }))
    );
    expect(asking).toMatchObject({ status: 'waiting', reason: 'Which file?' });
    const later = services(where, [[start('g'), reply(answer)]]);
    await syncWithStarts(where, later.run, merging, { issue: 7, marked: true });
    expect([later.specs.length, readPendingKeys(where)]).toEqual([0, ['7:2026-10-16T00:00:05.000Z']]);
    vi.setSystemTime(Date.parse('2026-10-16T00:11:00.000Z'));
    say(where, comment(7, 'morgan', true, 'hello.txt', '2026-10-16T00:10:30.000Z'));
    await syncWithStarts(where, later.run, merging, { issue: 7, marked: true });
    expect(later.specs.map(s => s.prompt.includes('hello.txt'))).toEqual([true]);
    expect(readPendingKeys(where)).toEqual(['7:2026-10-16T00:00:05.000Z']);
  });
});
