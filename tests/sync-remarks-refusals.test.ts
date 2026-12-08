import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncIssue } from '../src/run/sync.ts';
import { Store } from '../src/store.ts';
import { reply, start } from './fixtures.ts';
import { issuePath, writeIssueAt, makeIssueSubject } from './kit.ts';
import { takeStarts, services, say, comment, readTrace, syncWithStarts, failing } from './world.ts';
import { merging, waiting } from './tick-fixtures.ts';
import {
  beginRemarkWorkflow as begin,
  flow,
  asked,
  followUp,
  answer,
  makeInlineRemark as inline,
  makeRemarkSetup as setup,
  readRemarkOutcome as readOutcome,
  makeFiledRemarkReply as filedReply,
  makeEndedRemarks as ended,
  readRemarkPendingKeys as readPendingKeys,
  readRemarkBodies as readBodies,
  failed,
  readRemarkComments as readComments,
} from './sync-remarks-fixtures.ts';

describe('a plain comment on the pull request of a run', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-16T00:10:00.000Z') }));
  afterEach(() => void vi.useRealTimers());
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

  it('folds the answer and the follow-up link into one reply per remark and posts it once across a retry', async () => {
    const one = '2026-10-16T00:05:00.000Z';
    const two = '2026-10-16T00:05:01.000Z';
    const said = [
      { ...answer, under: `8:r-${one}` },
      { ...followUp, under: `8:r-${one}` },
      { kind: 'comment', body: 'Second answer.', under: `8:r-${two}` },
    ];
    const { where, run } = await ended([start('f'), reply(...said)]);
    say(where, inline(asked, one));
    say(where, inline('and this?', two));
    await takeStarts(where, run, merging);
    await run(failing(syncIssue(merging, { issue: 7, marked: true }), p => p.kind === 'comment'));
    await takeStarts(where, run, merging);
    await services(where, [[start('g'), reply(...said)]]).run(syncIssue(merging, { issue: 7, marked: true }));
    expect(await readOutcome(run)).toMatchObject({ filed: [followUp.title] });
    expect(readBodies(where, 8)).toEqual([...filedReply(9), 'Second answer.']);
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
    expect(readTrace(where.data, 'run-5').filter(t => 'handled' in t)).toEqual([]);
  });
});
