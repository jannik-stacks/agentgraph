import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runInstruction } from '../src/run/instruction.ts';
import { syncIssue } from '../src/run/sync.ts';
import { TrackerError, Subjects } from '../src/subjects.ts';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { Store } from '../src/store.ts';
import { Session } from '../src/session.ts';
import { readIssueNumber } from '../src/event.ts';
import type { Proposal } from '../src/plugins/proposal.ts';
import { reply, start, wrote } from './fixtures.ts';
import { issuePath, makeIssueSubject } from './kit.ts';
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

  it('recovers the plugin target after intake restarts and delivers the reply once', async () => {
    const { where, run } = setup();
    await run(waiting(where));
    const m = inline(asked, '2026-10-16T00:00:05.000Z');
    say(where, m);
    await takeStarts(where, run, merging);
    const calls = readTrace(where.data, 'run-7').flatMap(t => ('call' in t ? [t.call.input] : []));
    const restarted = services(where, [[start('g'), reply(answer)]]);
    await syncWithStarts(where, restarted.run, merging, { issue: 7, marked: true });
    await syncWithStarts(where, restarted.run, merging, { issue: 7, marked: true });
    expect(calls).toEqual([{ text: expect.stringContaining(asked), comment: m.comment!.id }]);
    expect(restarted.specs).toHaveLength(1);
    expect(readComments(where, 8).map(r => r.comment!.under)).toEqual([m.comment!.id]);
    expect(readPendingKeys(where)).toEqual([]);
  });

  it('refuses a restored reply whose target file is missing', async () => {
    const { where, run } = setup();
    await run(waiting(where));
    const m = inline(asked, '2026-10-16T00:00:05.000Z');
    say(where, m);
    await takeStarts(where, run, merging);
    rmSync(join(where.data, 'plugins', 'folder', 'replies'), { recursive: true });
    const restarted = services(where, [[start('g'), reply(answer)]]);
    await restarted.run(syncIssue(merging, { issue: 7, marked: true }));
    const refused = readTrace(where.data, 'run-7').flatMap(t =>
      'applied' in t && !t.applied.ok ? [t.applied.reason] : []
    );
    expect(refused).toContain('reply target is missing');
    expect(readComments(where, 8)).toEqual([]);
    expect(readPendingKeys(where)).toEqual([`8:${m.comment!.id}`]);
  });

  it('accepts a deleted line target at intake and refuses its post in the plugin after restart', async () => {
    const { where, run } = setup();
    await run(waiting(where));
    const m = inline(asked, '2026-10-16T00:00:05.000Z');
    say(where, m);
    const path = issuePath(where.tracker, 8, 'events.jsonl');
    await takeStarts(where, run, merging, async call => {
      writeFileSync(
        path,
        readFileSync(path, 'utf8')
          .split('\n')
          .filter(l => !l.includes(m.comment!.id))
          .join('\n')
      );
      return run(runInstruction(merging, call, true));
    });
    const restarted = services(where, [[start('g'), reply(answer)]]);
    await restarted.run(syncIssue(merging, { issue: 7, marked: true }));
    const refused = readTrace(where.data, 'run-7').flatMap(t =>
      'applied' in t && !t.applied.ok ? [t.applied.reason] : []
    );
    expect(restarted.specs).toHaveLength(1);
    expect(refused).toContain(`no review comment ${m.comment!.id} on #8`);
    expect(readComments(where, 8)).toEqual([]);
    expect(readPendingKeys(where)).toEqual([`8:${m.comment!.id}`]);
  });

  it('answers a comment on the issue of an ended run without a pull request', async () => {
    const { where, specs, run } = setup([start('f'), reply(answer)]);
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
          step: 'merge',
          status: 'done',
        })
      )
    );
    say(where, comment(7, 'morgan', true, asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('A person said this on #7:');
    expect(specs[0]!.prompt).toContain('The run has ended, so code can no longer change from here.');
    expect(specs[0]!.prompt.replaceAll(where.root, '<root>')).toMatchSnapshot();
  });

  it('asks an aside on a merged pull request of an ended run with the same prompt', async () => {
    const { where, specs, run } = await ended([start('f'), reply(answer)]);
    say(where, inline(asked, '2026-10-16T00:05:00.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt.replaceAll(where.root, '<root>')).toMatchSnapshot();
  });

  it('retries the comments of a failed aside and leaves a newer comment to the next aside', async () => {
    const { where, specs, run } = setup(failed, [start('f'), reply()], [start('g'), reply()]);
    await run(waiting(where));
    say(where, inline('first A', '2026-10-16T00:00:05.000Z'));
    say(where, inline('then B', '2026-10-16T00:00:06.000Z'));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    say(where, inline('later C', '2026-10-16T00:00:07.000Z'));
    await takeStarts(where, run, merging);
    await run(syncIssue(merging, { issue: 7, marked: true }));
    await syncWithStarts(where, run, merging, { issue: 7, marked: true });
    const said = specs.map(p => p.prompt.split('A person said this')[1]!.split('This checkout is')[0]!);
    expect(specs.map(s => s.prompt.replaceAll(where.root, '<root>'))).toMatchSnapshot();
    expect([...new Set(said.map(p => ['first A', 'then B', 'later C'].filter(t => p.includes(t)).join()))]).toEqual([
      'first A,then B',
      'later C',
    ]);
    expect(readTrace(where.data, 'run-7').flatMap(t => ('handled' in t ? [t.handled.events] : []))).toEqual([
      ['8:r-2026-10-16T00:00:05.000Z', '8:r-2026-10-16T00:00:06.000Z'],
      ['8:r-2026-10-16T00:00:07.000Z'],
    ]);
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
    expect([stored!.status, readPendingKeys(where)]).toEqual(['waiting', []]);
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
    expect([specs.length, readBodies(where, 8), readPendingKeys(where)]).toEqual([
      1,
      [expect.stringContaining('Paused on an agentgraph problem'), answer.body],
      [],
    ]);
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
        Effect.flatMap(s.get('issue-7-20261016000500000-034a00624882'), r =>
          s.put({ ...r!, step: 'merge', status: 'waiting' })
        )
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
      Effect.updateService(driveStored(bare.workflows.issue, begun, bare), Session, s => ({
        open: (spec: Parameters<typeof s.open>[0], work: Parameters<typeof s.open>[1]) => (
          say(where, comment(7, 'morgan', true, asked, '2026-10-16T00:00:05.000Z')),
          s.open(spec, work)
        ),
      }))
    );
    await takeStarts(where, run, bare);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ pendingCalls: true });
    vi.setSystemTime(Date.parse('2026-10-18T00:00:00.000Z'));
    const later = services(where, [[start('g'), reply(answer)]]);
    await takeStarts(where, run, bare);
    await later.run(syncIssue(bare, { issue: 7, marked: true }));
    expect(later.specs.map(s => s.prompt.includes(asked))).toEqual([true]);
    expect(readBodies(where, 7)).toContain(answer.body);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).not.toHaveProperty('pendingCalls');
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
      marks.push(JSON.parse(readFileSync(join(where.data, 'run-7', 'run.json'), 'utf8')).pendingCalls)
    );
    await syncWithStarts(where, later.run, merging, { issue: 7, marked: true });
    expect(marks).toEqual([true]);
  });

  it('holds a comment said while a step ran until its question is answered, then gives it to that session', async () => {
    const { where, run } = setup([start('f'), reply({ kind: 'ask', question: 'Which file?' })]);
    pullRequest(where);
    const begun = begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' });
    const asking = await run(
      Effect.updateService(driveStored(flow, begun, merging), Session, s => ({
        open: (spec: Parameters<typeof s.open>[0], work: Parameters<typeof s.open>[1]) => (
          say(where, comment(7, 'morgan', true, asked, '2026-10-16T00:00:05.000Z')),
          s.open(spec, work)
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
    expect([later.specs.map(s => s.prompt.includes(asked)), readPendingKeys(where)]).toEqual([[true], []]);
  });
});
