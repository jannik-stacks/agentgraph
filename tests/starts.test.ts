import type { Subject } from '../src/event.ts';
import { mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Effect } from 'effect';
import { fileStore, Store } from '../src/store.ts';
import { writeFileUnder } from '../src/read.ts';
import { describe, expect, it, vi } from 'vitest';
import { type Event, Refused } from '../src/plugin.ts';
import { readReplyTarget } from '../src/plugins/replies.ts';
import { readThreadLedger } from '../src/plugins/thread-ledger.ts';
import { takeStartEvents } from '../src/plugins/starts.ts';
import { pickReadyEvents, pollEvery, takeEachOnce } from '../src/plugins/poll.ts';
import { begin } from '../src/workflow.ts';
import { unmarkedNote } from '../src/plugins/context.ts';
import { syncIssue } from '../src/run/sync.ts';
import { fakeCall, makeIssueSubject, tmp } from './kit.ts';
import { makeCliCall, reply, start } from './fixtures.ts';
import type { Run } from '../src/record.ts';
import { small } from './tick-fixtures.ts';
import { makeTestEvent, services, syncWithStarts, world } from './world.ts';

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const said = (n: number, ms: number) =>
  makeTestEvent({ id: `m${n}`, issue: 7, kind: 'comment', actor: 'morgan', trusted: true, at: ago(ms) });
const take = (dir: string, items: Event[], took: (m: Event, tried?: string) => Promise<string | boolean>) =>
  takeEachOnce(dir, items, { since: ago(300_000), key: m => m.id, take: took });
const readTaken = (dir: string) => JSON.parse(readFileSync(join(dir, 'taken.json'), 'utf8'));
const intakeDir = (name: string) => {
  const dir = join(tmp(name), 'instance');
  mkdirSync(dir);
  return dir;
};

it('keeps the newest held comment and its due time across a stale read and restart', async () => {
  const dir = tmp('held-edit');
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const first = said(1, 200);
    const edited = { ...first, at: new Date(now - 100).toISOString(), comment: { ...first.comment!, body: 'edited' } };
    expect(await pickReadyEvents(dir, [edited], { debounceMs: 300 })).toEqual([]);
    clock.mockReturnValue(now + 50);
    expect(await pickReadyEvents(dir, [first], { debounceMs: 300 })).toEqual([]);
    clock.mockReturnValue(now + 199);
    expect(await pickReadyEvents(dir, [], { debounceMs: 300 })).toEqual([]);
    clock.mockReturnValue(now + 200);
    expect(await pickReadyEvents(dir, [], { debounceMs: 300 })).toEqual([edited]);
    expect(await pickReadyEvents(dir, [], { debounceMs: 300 })).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

describe('takeEachOnce', () => {
  it('offers items in time order until one call takes them, also when a later read no longer has them', async () => {
    const dir = tmp('take');
    const offered: string[] = [];
    const took = async (m: Event) => (offered.push(m.id), m.id === 'm1' || offered.length > 2);
    await take(dir, [said(2, 1000), said(1, 2000)], took);
    await take(dir, [said(1, 2000)], took);
    await take(dir, [], took);
    expect([offered, readTaken(dir).waiting]).toEqual([['m1', 'm2', 'm2'], []]);
  });

  it('records the run a take started, and hands an unfinished try to the next call', async () => {
    const dir = tmp('take');
    const tries: (string | undefined)[] = [];
    await expect(
      take(dir, [said(1, 1000)], async () => {
        throw new Error('the engine went away');
      })
    ).rejects.toThrow('the engine went away');
    await take(dir, [], async (_, tried) => (tries.push(tried), 'run-1'));
    expect([tries.length, typeof tries[0], readTaken(dir).taken.m1.run]).toEqual([1, 'string', 'run-1']);
  });

  it('keeps every waiting item on disk while it offers one, so a crash loses none', async () => {
    const dir = tmp('take');
    await take(dir, [said(1, 2000), said(2, 1000)], async () => false);
    const saved: string[][] = [];
    await take(dir, [], async () => (saved.push(readTaken(dir).waiting.map((m: Event) => m.id)), false));
    expect(saved).toEqual([
      ['m1', 'm2'],
      ['m1', 'm2'],
    ]);
  });

  it('offers the newest read of a waiting item, so an edit while it waits is seen', async () => {
    const dir = tmp('take');
    const first = said(1, 2000);
    await take(dir, [first], async () => false);
    const bodies: string[] = [];
    const edited = { ...first, comment: { id: 'm1', author: 'morgan', body: 'edited', at: first.at } };
    await take(dir, [edited], async m => (bodies.push(m.comment?.body ?? ''), true));
    expect(bodies).toEqual(['edited']);
  });

  it('forgets a taken key older than since once no call offers it', async () => {
    const dir = tmp('take');
    await take(dir, [said(0, 3_600_000), said(9, 1000)], async () => true);
    await take(dir, [said(9, 1000)], async () => true);
    expect(Object.keys(readTaken(dir).taken)).toEqual(['m9']);
  });
});

describe('a tracker poll that takes what it reads', () => {
  it('delivers a held burst once and starts from it after the live run ends, past the lookback', async () => {
    const dir = intakeDir('poll-take');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const label = makeTestEvent({
      id: 'l1',
      issue: 7,
      kind: 'label',
      label: 'go',
      actor: 'morgan',
      trusted: true,
      at: ago(60),
    });
    const source = [label, said(2, 0)];
    let live = true;
    const started: string[] = [];
    const delivered: string[][] = [];
    const running = begin(small.workflows.issue!, { id: 'run-0', subject: makeIssueSubject(7), started: ago(10_000) });
    const call = fakeCall({
      listRuns: async () => (live ? [running] : []),
      startRun: async ({ workflow }: { workflow: string }) => (started.push(workflow), { ...running, id: 'run-1' }),
      writeTrace: async () => ({ at: ago(0) }),
    });
    const starts = {
      call,
      log: () => {},
      instance: {
        tracker: { plugin: 'folder' },
        name: 'a',
        data: tmp('runs'),
        on: { issue: { issues: { label: 'go' } } },
      },
      write: async () => {},
      read: async (n: number) => ({ number: n, state: 'open' }) as never,
      self: async () => 'agentgraph[bot]',
    };
    const poll = pollEvery(
      dir,
      async since => {
        const events = await pickReadyEvents(
          dir,
          source.filter(m => m.at >= since),
          { debounceMs: 300 }
        );
        await takeStartEvents(starts, events, { dir, since });
        if (events.length) delivered.push(events.map(m => m.id));
      },
      { everyMs: 3_600_000, gapMs: 5, lookbackMs: 50 }
    );
    try {
      await poll.first;
      expect(delivered).toEqual([]);
      expect(JSON.parse(readFileSync(join(dir, 'held.json'), 'utf8'))).toMatchObject({
        due: now + 300,
        events: [{ id: 'l1' }, { id: 'm2' }],
      });
      clock.mockReturnValue(now + 300);
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      expect(started).toEqual([]);
      live = false;
      clock.mockReturnValue(now + 310);
      poll.poke();
      await vi.waitFor(() => expect(started).toHaveLength(1));
    } finally {
      await poll.stop();
      clock.mockRestore();
    }
    expect([delivered, started]).toEqual([[['l1', 'm2']], ['issue']]);
  });
});

const shape = (runs: Run[]) => runs.map(r => [r.workflow, r.step, r.status]);

describe('syncWithStarts', () => {
  const asked = [[start('i1'), reply({ kind: 'ask', question: 'Which greeting?' })]];
  const waiting = [['issue', 'implement', 'waiting']];

  it('syncs an issue that asks to a waiting implement step', async () => {
    const plain = world();
    expect(shape(await services(plain, asked).run(syncIssue(small, { issue: 7 })))).toEqual(waiting);
  });

  it('runs the folder tracker start pass, keeps its cursor in the plugin folder, then syncs as a plain sync does', async () => {
    const taken = world();
    const after = shape(await syncWithStarts(taken, services(taken, asked).run, small, { issue: 7 }));
    const cursor = readFileSync(join(taken.data, 'plugins', 'folder', basename(dirname(taken.data)), 'cursor'), 'utf8');
    expect([after, Number.isNaN(Date.parse(cursor))]).toEqual([waiting, false]);
  });
});

describe('pull request moves', () => {
  const event = (kind: Event['kind'], more: Partial<Event> = {}) =>
    makeTestEvent({ issue: 7, kind, actor: 'morgan', trusted: true, at: ago(1000), ...more });
  const review = (body: string, id = 'r', more: Partial<NonNullable<Event['comment']>> = {}) => ({
    comment: { id, author: 'morgan', body, at: ago(1000), ...more },
  });
  const line = (path: string, n: number, body: string) =>
    event('comment', { id: `${path}`, ...review(body, 'l', { path, line: n }), at: ago(2000) });
  const takeMoves = async (
    events: Event[],
    {
      on = {},
      live = true,
      refuse = false,
      busy = false,
      issue,
      others = [],
      bare = false,
      dir = intakeDir('moves'),
      data = tmp('runs'),
      since = ago(300_000),
    }: {
      on?: object;
      live?: boolean;
      refuse?: boolean | string;
      busy?: boolean;
      issue?: object;
      others?: Run[];
      bare?: boolean;
      dir?: string;
      data?: string;
      since?: string;
    } = {}
  ) => {
    const run = {
      ...begin(small.workflows.issue!, { id: 'run-7', subject: makeIssueSubject(7), started: ago(60_000) }),
    };
    const view = { ...run, status: live ? ('waiting' as const) : ('done' as const), branch: 'agentgraph/7' };
    const calls: unknown[][] = [];
    const ats: string[] = [];
    const keys: string[] = [];
    const record =
      (name: string) =>
      async ({ at, key, ...input }: { at: string; key: string; id: string }) => {
        calls.push([name, input]);
        ats.push(at);
        keys.push(key);
        if (refuse === true || refuse === input.id)
          throw new Refused({ reason: 'no', ...(busy && { busy: true as const }) });
        return view;
      };
    const call = fakeCall({
      listRuns: async ({ subject }: { subject?: Subject }) =>
        (bare ? [] : [view, ...others]).filter(
          r => subject === undefined || (r.subject.id === subject.id && r.subject.plugin === subject.plugin)
        ),
      stopRun: record('stopRun'),
      moveRun: record('moveRun'),
      tellRun: record('tellRun'),
      writeTrace: async () => ({ at: ago(0) }),
    });
    const written: unknown[] = [];
    const starts = {
      call,
      log: () => {},
      instance: {
        tracker: { plugin: 'folder' },
        name: 'a',
        data,
        on: { issue: on, router: {} } as Record<string, Record<string, unknown>>,
      },
      write: async (n: number, p: unknown) => void written.push([n, p]),
      read: async (n: number) => ({ number: n, state: 'open', pull: { branch: 'agentgraph/7' }, ...issue }) as never,
      self: async () => 'agentgraph[bot]',
    };
    await takeStartEvents(starts, events, { dir, since });
    return {
      calls,
      ats,
      keys,
      written,
      waiting: JSON.parse(readFileSync(join(dir, 'starts', 'taken.json'), 'utf8')).waiting,
    };
  };
  const id = { id: 'run-7', instance: 'a', reply: 7, actor: 'morgan' };

  it('sends a change request back with its body and its line comments, at the time of the review', async () => {
    const lines = [line('a.ts', 3, 'rename'), line('b.ts', 9, 'drop')];
    const requested = event('changes_requested', review('fix these'));
    const { calls, ats } = await takeMoves([...lines, requested]);
    expect(ats).toEqual([requested.at]);
    expect(calls).toEqual([
      ['moveRun', { ...id, move: 'back', why: 'fix these\na.ts:3, id l: rename\nb.ts:9, id l: drop' }],
    ]);
    expect((await takeMoves([...lines, event('changes_requested')])).calls).toEqual([
      ['moveRun', { ...id, move: 'back', why: 'changes requested\na.ts:3, id l: rename\nb.ts:9, id l: drop' }],
    ]);
  });

  it('saves a change request line target with the move call identity before delivery', async () => {
    const dir = intakeDir('move-thread');
    const requested = event('changes_requested', review('fix these'));
    const note = line('a.ts', 3, 'rename');
    await takeMoves([note, requested], { dir });
    const ledger = await readThreadLedger(dirname(dir), 'run-7');
    expect(ledger.targets).toEqual([
      { issue: 7, id: 'l', under: 'l', at: note.at, trigger: `7:changes_requested:${requested.id}` },
    ]);
  });

  it('keeps the line comments of a refused change request for the later pass that reads only the review', async () => {
    const dir = intakeDir('moves');
    const requested = event('changes_requested', review('fix these'));
    await takeMoves([line('a.ts', 3, 'rename'), requested], { refuse: true, dir });
    expect((await takeMoves([requested], { dir })).calls).toEqual([
      ['moveRun', { ...id, move: 'back', why: 'fix these\na.ts:3, id l: rename' }],
    ]);
  });

  it('passes on a merge, an approval or the approved label, and reacts to the label', async () => {
    const { calls, written } = await takeMoves([
      event('merged'),
      event('approved'),
      event('label', { label: 'approved' }),
    ]);
    expect(calls).toEqual([1, 2, 3].map(() => ['moveRun', { ...id, move: 'pass' }]));
    expect(written).toEqual([[7, { kind: 'react' }]]);
  });

  it('names each event by its own key, and a comment by its comment', async () => {
    const approved = event('approved', { id: 'a' });
    const merged = event('merged', { id: 'b', at: approved.at });
    expect((await takeMoves([approved, merged])).keys).toEqual(['7:approved:a', '7:merged:b']);
    expect((await takeMoves([event('comment', review('also this', 'c'))], { live: false })).keys).toEqual(['7:c']);
  });

  it('takes a comment again once its body, edit marker or trust verdict changes', async () => {
    const dir = intakeDir('moves');
    const said = event('comment', { id: 'c', trusted: false, ...review('also this', 'c') });
    const trusted = { ...said, trusted: true };
    const edited = { ...trusted, ...review('also that', 'c', { edited: ago(500) }) };
    const keys = [];
    for (const m of [said, trusted, trusted, edited, edited])
      keys.push((await takeMoves([m], { live: false, dir })).keys);
    expect(keys).toEqual([[], ['7:c'], [], [`7:c:${edited.comment.edited}`], []]);
  });

  it('stops on a close, and not on the close of a merged pull request', async () => {
    expect((await takeMoves([event('closed')])).calls).toEqual([['stopRun', { ...id, why: 'closed' }]]);
    const merged = await takeMoves([event('closed', { issue: 8 })], { issue: { state: 'merged' } });
    expect(merged.calls).toEqual([]);
  });

  it('passes a run whose pull request merged in the same pass as its issue closed, in either order, and does not stop it', async () => {
    const closed = event('closed', { at: ago(2000) });
    const merged = event('merged', { issue: 8, at: ago(1000) });
    expect((await takeMoves([closed, merged])).calls).toEqual([['moveRun', { ...id, reply: 8, move: 'pass' }]]);
    const mergedFirst = event('merged', { issue: 8, at: ago(2000) });
    const closedAfter = event('closed', { at: ago(1000) });
    expect((await takeMoves([mergedFirst, closedAfter])).calls).toEqual([
      ['moveRun', { ...id, reply: 8, move: 'pass' }],
    ]);
  });

  it('keeps a move while the engine holds no runs yet, so runs restored later still get it', async () => {
    const bare = await takeMoves([event('approved')], { bare: true });
    expect([bare.calls, bare.waiting.length]).toEqual([[], 1]);
  });

  it('starts nothing on a pull request from the label of an issue trigger', async () => {
    const started: string[] = [];
    const call = fakeCall({
      listRuns: async () => [],
      startRun: async ({ workflow }: { workflow: string }) => (started.push(workflow), {}) as never,
    });
    const starts = {
      call,
      log: () => {},
      instance: {
        tracker: { plugin: 'folder' },
        name: 'a',
        data: tmp('runs'),
        on: { issue: { issues: { label: 'go' } } },
      },
      write: async () => {},
      read: async (n: number) => ({ number: n, state: 'open', pull: { branch: 'b' } }) as never,
      self: async () => 'agentgraph[bot]',
    };
    await takeStartEvents(starts, [event('label', { label: 'go' })], { dir: intakeDir('moves'), since: ago(300_000) });
    expect(started).toEqual([]);
  });

  it('keeps a start the engine refused as busy waiting, and starts it on the next pass', async () => {
    const dir = intakeDir('busy-start');
    let busy = true;
    const started: string[] = [];
    const call = fakeCall({
      listRuns: async () => [],
      startRun: async ({ workflow }: { workflow: string }) => {
        if (busy) throw new Refused({ reason: '#7 is busy', busy: true });
        started.push(workflow);
        return { id: 'run-1' } as never;
      },
      writeTrace: async () => ({ at: ago(0) }),
    });
    const starts = {
      call,
      log: () => {},
      instance: {
        tracker: { plugin: 'folder' },
        name: 'a',
        data: tmp('runs'),
        on: { issue: { issues: { label: 'go' } } },
      },
      write: async () => {},
      read: async (n: number) => ({ number: n, state: 'open' }) as never,
      self: async () => 'agentgraph[bot]',
    };
    await takeStartEvents(starts, [event('label', { label: 'go' })], { dir, since: ago(300_000) });
    busy = false;
    await takeStartEvents(starts, [], { dir, since: ago(300_000) });
    expect(started).toEqual(['issue']);
  });

  it('starts from a move label on an empty engine, and moves the run restored after it once', async () => {
    const dir = intakeDir('moves');
    const restored = {
      ...begin(small.workflows.issue!, { id: 'run-7', subject: makeIssueSubject(7), started: ago(60_000) }),
      status: 'waiting' as const,
      branch: 'agentgraph/7',
    };
    let runs: Run[] = [];
    const calls: string[][] = [];
    const call = fakeCall({
      listRuns: async ({ subject }: { subject?: Subject }) =>
        runs.filter(r => subject === undefined || (r.subject.id === subject.id && r.subject.plugin === subject.plugin)),
      startRun: async ({ workflow }: { workflow: string }) => {
        calls.push(['startRun', workflow]);
        const started = { ...restored, id: 'review-1', workflow, started: ago(0) };
        runs = [...runs, started];
        return started;
      },
      moveRun: async ({ id }: { id: string }) => (calls.push(['moveRun', id]), restored),
      writeTrace: async () => ({ at: ago(0) }),
    });
    const starts = {
      call,
      log: () => {},
      instance: {
        tracker: { plugin: 'folder' },
        name: 'a',
        data: tmp('runs'),
        on: { issue: {}, review: { issues: { label: 'approved' } } },
      },
      write: async () => {},
      read: async (n: number) => ({ number: n, state: 'open' }) as never,
      self: async () => 'agentgraph[bot]',
    };
    await takeStartEvents(starts, [event('label', { label: 'approved' })], { dir, since: ago(300_000) });
    const empty = [...calls];
    runs = [...runs, restored];
    await takeStartEvents(starts, [], { dir, since: ago(300_000) });
    await takeStartEvents(starts, [], { dir, since: ago(300_000) });
    expect([empty, calls]).toEqual([
      [['startRun', 'review']],
      [
        ['startRun', 'review'],
        ['moveRun', 'run-7'],
      ],
    ]);
  });

  it('finds the run on the branch of a pull request that also has an ended run of its own', async () => {
    const review = {
      ...begin(small.workflows.issue!, { id: 'review-8', subject: makeIssueSubject(8), started: ago(90_000) }),
      status: 'done' as const,
    };
    expect((await takeMoves([event('approved', { issue: 8 })], { others: [review] })).calls).toEqual([
      ['moveRun', { ...id, reply: 8, move: 'pass' }],
    ]);
  });

  it('finds the run on the branch of a pull request that has a live router run of its own', async () => {
    const router = {
      ...begin(small.workflows.issue!, { id: 'router-8', subject: makeIssueSubject(8), started: ago(90_000) }),
      workflow: 'router',
      status: 'waiting' as const,
    };
    expect((await takeMoves([event('approved', { issue: 8 })], { others: [router] })).calls).toEqual([
      ['moveRun', { ...id, reply: 8, move: 'pass' }],
    ]);
  });

  it('moves the run whose branch is the head of the pull request', async () => {
    expect((await takeMoves([event('approved', { issue: 8 })])).calls).toEqual([
      ['moveRun', { ...id, reply: 8, move: 'pass' }],
    ]);
    expect(
      (await takeMoves([event('approved', { issue: 8 })], { issue: { pull: { branch: 'other' } } })).calls
    ).toEqual([]);
  });

  it('does not move another source owner run on the same pull request branch', async () => {
    const foreign = {
      ...begin(small.workflows.issue!, { id: 'foreign', subject: { plugin: 'other', id: '7' }, started: ago(60_000) }),
      status: 'waiting' as const,
      branch: 'agentgraph/7',
    };
    expect((await takeMoves([event('approved', { issue: 8 })], { others: [foreign] })).calls).toEqual([
      ['moveRun', { ...id, reply: 8, move: 'pass' }],
    ]);
  });

  it.each([
    ['stops on a merge', { merged: 'stop' }, event('merged'), [['stopRun', { ...id, why: 'merged' }]]],
    [
      'answers a review',
      { changes_requested: 'answer' },
      event('changes_requested'),
      [['tellRun', { ...id, text: 'changes requested' }]],
    ],
    ['ignores an approval', { approved: 'none' }, event('approved'), []],
    [
      'uses the usual move for a bot',
      { approved: 'none' },
      event('approved', { bot: true }),
      [['moveRun', { ...id, move: 'pass' }]],
    ],
  ] as const)('on map: %s', async (_, on, m, calls) => {
    expect((await takeMoves([m], { on })).calls).toEqual(calls);
  });

  it('tells the older work run when a newer router run refuses, and skips runs whose workflow is gone', async () => {
    const other = (id: string, workflow: string, ms: number) => ({
      ...begin(small.workflows.issue!, { id, subject: makeIssueSubject(7), started: ago(ms) }),
      workflow,
      status: 'waiting' as const,
      branch: 'agentgraph/7',
    });
    const said = event('comment', review('also this', 'c'));
    const routed = await takeMoves([said], { refuse: 'run-9', others: [other('run-9', 'router', 30_000)] });
    const gone = await takeMoves([said], { others: [other('run-8', 'gone', 30_000)] });
    expect([routed, gone].map(t => t.calls.map(c => (c[1] as { id: string }).id))).toEqual([
      ['run-9', 'run-7'],
      ['run-7'],
    ]);
  });

  it('keeps a comment an ended run refuses as busy for a later pass, and tells no older run', async () => {
    const older = {
      ...begin(small.workflows.issue!, { id: 'run-6', subject: makeIssueSubject(7), started: ago(90_000) }),
      status: 'done' as const,
    };
    const told = await takeMoves([event('comment', review('also this', 'c'))], {
      live: false,
      refuse: true,
      busy: true,
      others: [older],
    });
    expect([told.calls.map(c => (c[1] as { id: string }).id), told.waiting.length]).toEqual([['run-7'], 1]);
  });

  it('keeps only the edited version of a comment a busy run refused', async () => {
    const dir = intakeDir('moves');
    const first = event('comment', { id: 'c', ...review('delete X', 'c') });
    await takeMoves([first], { live: false, refuse: true, busy: true, dir });
    const edited = { ...first, ...review('keep X', 'c', { edited: ago(500) }) };
    const told = await takeMoves([edited], { live: false, dir });
    expect([told.calls.map(c => (c[1] as { text: string }).text), told.waiting]).toEqual([
      [`keep X\n\n${unmarkedNote}`],
      [],
    ]);
  });

  it('retries the held edited comment when a stale source read arrives', async () => {
    const dir = intakeDir('stale-held-move');
    const first = event('comment', { id: 'c', ...review('old text', 'c') });
    const edited = { ...first, at: ago(500), ...review('new text', 'c', { edited: ago(500) }) };
    await takeMoves([edited], { live: false, refuse: true, busy: true, dir });
    const retried = await takeMoves([first], { live: false, dir });
    const replay = await takeMoves([edited], { live: false, dir });
    const stale = await takeMoves([first], { live: false, dir });
    expect(retried.calls.map(c => (c[1] as { text: string }).text)).toEqual([`new text\n\n${unmarkedNote}`]);
    expect(retried.waiting).toEqual([]);
    expect(replay.calls).toEqual([]);
    expect(stale.calls).toEqual([]);
  });

  it('delivers an edited held comment once after its due time across intake restarts', async () => {
    const dir = intakeDir('held-edit-intake');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const first = event('comment', { ...review('old text', 'c'), at: new Date(now).toISOString() });
      expect(await pickReadyEvents(dir, [first], { debounceMs: 1000 })).toEqual([]);
      clock.mockReturnValue(now + 200);
      const edited = {
        ...first,
        at: new Date(now + 200).toISOString(),
        comment: { ...first.comment!, body: 'new text', edited: new Date(now + 200).toISOString() },
      };
      expect(await pickReadyEvents(dir, [edited], { debounceMs: 1000 })).toEqual([]);
      clock.mockReturnValue(now + 1199);
      expect(await pickReadyEvents(dir, [], { debounceMs: 1000 })).toEqual([]);
      clock.mockReturnValue(now + 1200);
      const ready = await pickReadyEvents(dir, [], { debounceMs: 1000 });
      const firstDelivery = await takeMoves(ready, { dir, live: false });
      const replay = await takeMoves([edited], { dir, live: false });
      expect(firstDelivery.calls.map(c => (c[1] as { text: string }).text)).toEqual([`new text\n\n${unmarkedNote}`]);
      expect(replay.calls).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps a refused move for a later pass while the run is live, and drops it once the run ended', async () => {
    expect((await takeMoves([event('approved')], { refuse: true })).waiting).toHaveLength(1);
    expect((await takeMoves([event('closed')], { refuse: true })).waiting).toHaveLength(1);
    const dir = intakeDir('moves');
    await takeMoves([event('closed')], { refuse: true, dir });
    const retried = await takeMoves([], { dir });
    expect([retried.calls, retried.waiting]).toEqual([[['stopRun', { ...id, why: 'closed' }]], []]);
    expect((await takeMoves([event('approved')], { live: false })).calls).toEqual([]);
  });

  it('tells an ended run who wrote a line comment and where it sits', async () => {
    expect((await takeMoves([line('a.ts', 3, 'rename')], { live: false })).calls).toEqual([
      ['tellRun', { ...id, text: `a.ts:3: rename\n\n${unmarkedNote}`, comment: 'l' }],
    ]);
  });

  it('persists the line target before a busy delivery and reuses it when intake restarts', async () => {
    const dir = intakeDir('moves');
    const m = line('a.ts', 3, 'rename');
    await takeMoves([m], { live: false, refuse: true, busy: true, dir });
    const target = await readReplyTarget(dirname(dir), m.issue, m.comment!.id);
    const retried = await takeMoves([], { live: false, dir });
    const duplicate = await takeMoves([m], { live: false, dir });
    expect(target).toEqual({ under: 'l' });
    expect(retried.calls).toEqual([['tellRun', { ...id, text: `a.ts:3: rename\n\n${unmarkedNote}`, comment: 'l' }]]);
    expect(duplicate.calls).toEqual([]);
  });

  it.each(['pending', 'reply', 'notice', 'write'] as const)(
    'retains a target referenced by %s and prunes it after that reference ends',
    async reference => {
      const dir = intakeDir('retained-target');
      const data = tmp('retained-runs');
      const m = line('a.ts', 3, 'rename');
      await takeMoves([m], { dir, data, bare: true });
      const begun = begin(small.workflows.issue!, { id: 'run-7', subject: makeIssueSubject(7), started: ago(60_000) });
      const call = makeCliCall('answer', { issue: 7, input: { text: 'rename', comment: 'l' } });
      const use = <A, E>(effect: Effect.Effect<A, E, Store>) =>
        Effect.runPromise(effect.pipe(Effect.provide(fileStore(data))));
      await use(
        Effect.flatMap(Store, s =>
          s.put({
            ...begun,
            status: 'done',
            ...(reference === 'reply' && { replyTo: [{ issue: 7, id: 'l' }] }),
            ...(reference === 'notice' && { pendingReplies: [{ issue: 7, id: 'l' }] }),
            ...(reference === 'write' && { attempt: 'a1', passed: { tree: 't', head: 'h', base: 'b' } }),
          })
        )
      );
      await use(Effect.flatMap(Store, s => s.trace(begun.id, { at: m.at, step: begun.step, call })));
      if (reference !== 'pending')
        await use(
          Effect.flatMap(Store, s => s.trace(begun.id, { at: m.at, step: begun.step, handled: { events: [call.id] } }))
        );
      await writeFileUnder(
        data,
        'run-7/frozen/a1.json',
        JSON.stringify({
          drafts: [],
          world: {
            controls: [],
            pushes: [],
            plan: [{ proposal: { kind: 'comment', body: 'Done' }, on: { issue: 7, under: 'l' } }],
          },
        })
      );
      await takeMoves([], { dir, data, bare: true, since: ago(0) });
      const retained = await readReplyTarget(dirname(dir), 7, 'l');
      await use(
        Effect.flatMap(Store, s => s.trace(begun.id, { at: m.at, step: begun.step, handled: { events: [call.id] } }))
      );
      await use(Effect.flatMap(Store, s => s.put({ ...begun, status: 'done' })));
      await takeMoves([], { dir, data, bare: true, since: ago(0) });
      expect([retained, await readReplyTarget(dirname(dir), 7, 'l')]).toEqual([{ under: 'l' }, { under: null }]);
      expect(JSON.parse(readFileSync(join(dir, 'starts', 'taken.json'), 'utf8')).taken).toEqual({});
    }
  );

  it('does not retain a source target for another owner with the same comment id', async () => {
    const dir = intakeDir('foreign-target');
    const data = tmp('foreign-runs');
    const m = line('a.ts', 3, 'rename');
    await takeMoves([m], { dir, data, bare: true });
    const foreign = begin(small.workflows.issue!, {
      id: 'foreign',
      subject: { plugin: 'other', id: '7' },
      started: ago(60_000),
    });
    const call = makeCliCall('answer', { issue: 7, input: { text: 'rename', comment: 'l' } });
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* Store;
        yield* store.put({ ...foreign, status: 'done' });
        yield* store.trace(foreign.id, { at: m.at, step: foreign.step, call });
      }).pipe(Effect.provide(fileStore(data)))
    );
    await takeMoves([], { dir, data, bare: true, since: ago(0) });
    expect(await readReplyTarget(dirname(dir), 7, 'l')).toEqual({ under: null });
  });

  it('tells an ended run the body of a change request as a remark', async () => {
    const requested = event('changes_requested', review('also rename the helper'));
    expect((await takeMoves([requested], { live: false })).calls).toEqual([
      ['tellRun', { ...id, text: `also rename the helper\n\n${unmarkedNote}`, comment: 'r' }],
    ]);
    expect((await takeMoves([requested])).calls).toEqual([
      ['moveRun', { ...id, move: 'back', why: 'also rename the helper' }],
    ]);
  });
});
