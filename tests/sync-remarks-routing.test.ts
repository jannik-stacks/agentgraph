import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/store.ts';
import { reply, start } from './fixtures.ts';
import { say, comment, readTrace, syncWithStarts } from './world.ts';
import { merging, waiting } from './tick-fixtures.ts';
import {
  routed,
  asked,
  followUp,
  makeInlineRemark as inline,
  writeMergedRemark as land,
  makeRemarkSetup as setup,
  readRemarkOutcome as readOutcome,
  makeFiledRemarkReply as filedReply,
} from './sync-remarks-fixtures.ts';

describe('a plain comment on the pull request of a run', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-16T00:10:00.000Z') }));
  afterEach(() => void vi.useRealTimers());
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
    });
  });
});
