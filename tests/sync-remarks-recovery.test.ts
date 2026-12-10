import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncIssue } from '../src/run/sync.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { getReplyKey } from '../src/run/events.ts';
import { Store } from '../src/store.ts';
import { Session } from '../src/session.ts';
import { reply, start, wrote } from './fixtures.ts';
import { makeIssueSubject } from './kit.ts';
import {
  takeStarts,
  services,
  say,
  comment,
  readTrace,
  push,
  pullRequest,
  syncWithStarts,
  driveStored,
  failing,
} from './world.ts';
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
  makeEndedRemarks as ended,
  readRemarkPendingKeys as readPendingKeys,
  readRemarkBodies as readBodies,
  failed,
  readRemarkComments as readComments,
} from './sync-remarks-fixtures.ts';

describe('a plain comment on the pull request of a run', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-16T00:10:00.000Z') }));
  afterEach(() => void vi.useRealTimers());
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

  it('posts a refusal with its text, thread, key and receipt once, also when its handled line is lost', async () => {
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
    const at = '2026-10-16T00:05:00.000Z';
    say(where, inline(asked, at));
    await syncWithStarts(where, run, mute, { issue: 7, marked: true });
    const body = 'agentgraph did not answer this: no step of issue answers comments';
    const operation = getReplyKey('run-7', `8:r-${at}`, 'refuse');
    const receipt = () => readTrace(where.data, 'run-7').flatMap(t => ('applied' in t ? [t.applied] : []));
    const first = receipt();
    expect(first).toMatchObject([
      { proposal: { kind: 'comment', body, under: `r-${at}` }, ok: true, operation, issue: 8 },
    ]);
    expect(readComments(where, 8).map(m => [m.comment!.body.split('\n\n⁂')[0], m.comment!.under])).toEqual([
      [body, `r-${at}`],
    ]);
    const path = join(where.data, 'run-7', 'trace.jsonl');
    writeFileSync(
      path,
      readFileSync(path, 'utf8')
        .split('\n')
        .filter(l => !l.includes('"handled"'))
        .join('\n')
    );
    await syncWithStarts(where, run, mute, { issue: 7, marked: true });
    expect(readComments(where, 8)).toHaveLength(1);
    expect(receipt()).toEqual(first);
    expect(readPendingKeys(where)).toEqual([]);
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
    await run(waiting(where));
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
      Effect.updateService(driveStored(bare.workflows.issue, begun, bare), Session, s => ({
        open: (spec: Parameters<typeof s.open>[0], work: Parameters<typeof s.open>[1]) => (
          say(where, comment(7, 'morgan', true, asked, '2026-10-16T00:00:05.000Z')),
          s.open(spec, work)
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
});
