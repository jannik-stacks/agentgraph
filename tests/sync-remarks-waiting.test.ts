import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncIssue } from '../src/run/sync.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { Store } from '../src/store.ts';
import { reply, start } from './fixtures.ts';
import { makeIssueSubject } from './kit.ts';
import { takeStarts, services, say, comment, readTrace, syncWithStarts, failing } from './world.ts';
import { merging, waiting } from './tick-fixtures.ts';
import {
  beginRemarkWorkflow as begin,
  flow,
  asked,
  followUp,
  answer,
  makeInlineRemark as inline,
  writeMergedRemark as land,
  makeRemarkSetup as setup,
  readRemarkOutcome as readOutcome,
  makeFiledRemarkReply as filedReply,
  makeEndedRemarks as ended,
  readRemarkPendingKeys as readPendingKeys,
  readRemarkBodies as readBodies,
  failed,
} from './sync-remarks-fixtures.ts';

describe('a plain comment on the pull request of a run', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-16T00:10:00.000Z') }));
  afterEach(() => void vi.useRealTimers());
  it('still links a filed issue in a reply even when the agent has no comment tool', async () => {
    const quiet = {
      ...merging,
      agents: { ...merging.agents, implementor: { ...merging.agents.implementor!, tools: ['folder.issue'] } },
    };
    const { where, run } = setup([start('f'), reply(followUp)]);
    await run(waiting(where));
    land(where, '2026-10-16T00:00:25.000Z');
    await syncWithStarts(where, run, quiet, { issue: 7, marked: true });
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, quiet, { issue: 7, marked: true });
    expect(await readOutcome(run)).toMatchObject({ replies: ['#9'], filed: [followUp.title] });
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
    await run(waiting(where));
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
    await again.run(syncIssue(merging, { issue: 7, marked: true }));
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
    const kept = readTrace(where.data, 'run-7').filter(t => 'handled' in t);
    expect(JSON.stringify(kept)).not.toContain('2026-10-16T00:05:00.000Z');
  });

  it('does not abort a scan on a waiting run whose step is gone', async () => {
    const { where, run } = setup();
    await run(waiting(where));
    await run(Effect.flatMap(Store, s => Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, step: 'gone' }))));
    await expect(syncWithStarts(where, run, merging, { issue: 7, marked: true })).resolves.toBeDefined();
  });
});
