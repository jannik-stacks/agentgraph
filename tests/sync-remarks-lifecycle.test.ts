import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store.ts';
import { reply, start } from './fixtures.ts';
import { issuePath, writeIssueAt } from './kit.ts';
import { services, say, comment, readTrace, syncWithStarts } from './world.ts';
import { merging, waiting } from './tick-fixtures.ts';
import {
  flow,
  routed,
  asked,
  followUp,
  answer,
  makeInlineRemark as inline,
  writeMergedRemark as land,
  makeRemarkSetup as setup,
  readRemarkOutcome as readOutcome,
  makeEndedRemarks as ended,
  failed,
  readRemarkComments as readComments,
} from './sync-remarks-fixtures.ts';

describe('a plain comment on the pull request of a run', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-16T00:10:00.000Z') }));
  afterEach(() => void vi.useRealTimers());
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
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ pendingCalls: true });
    const again = services(where, [[start('f'), reply(followUp, answer)]]);
    await syncWithStarts(where, again.run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, again.run, merging, { issue: 7, marked: true });
    expect([specs.length, again.specs.length]).toEqual([2, 1]);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).not.toHaveProperty('pendingCalls');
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

  it('still applies only the calls its tools accept when one is refused', async () => {
    const { where, specs, run } = setup(
      [start('f'), reply({ kind: 'merge', number: 8, head: 'x' }, answer)],
      [reply(answer)]
    );
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs).toHaveLength(1);
    expect(await readOutcome(run)).toMatchObject({ replies: [answer.body], filed: [] });
  });

  it('keeps the comment when an issue is refused and posts no reply that claims it', async () => {
    const vague = { ...followUp, body: asked };
    const { where, run } = setup([start('f'), reply(vague, answer)]);
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(await readOutcome(run)).toMatchObject({ replies: [], filed: [] });
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({
      pendingCalls: true,
    });
    const applied = readTrace(where.data, 'run-7').filter(t => 'applied' in t);
    expect(applied.map(t => 'applied' in t && t.applied.ok)).toEqual([false]);
  });

  it('answers a distinct comment that shares its time with the cursor and never moves the cursor back', async () => {
    const { where, specs, run } = setup();
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const before = '2026-10-16T00:00:25.000Z';
    const m = comment(8, 'morgan', true, asked, before);
    say(where, { ...m, id: 'same-time', comment: { ...m.comment!, id: 'same-time' } });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs.map(s => s.prompt.includes(asked))).toEqual([true]);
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
});
