import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { readIssueNumber } from '../src/event.ts';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, FiberMap, Layer, Stream } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { Subjects } from '../src/subjects.ts';
import { syncTracker, makeDrivePool } from '../src/run/pool.ts';
import { scanIssuesAndRunningRuns } from '../src/run/scan.ts';
import { syncIssue } from '../src/run/sync.ts';
import { findRunInstance, getServed, useFallback, serving } from '../src/run/served.ts';
import { makeSlots, slotRankRef, slotsRef, waitForSlot } from '../src/run/execute.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { Session } from '../src/session.ts';
import { fileStore, Store } from '../src/store.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { replaySession } from './doubles/session.ts';
import { makeTestGraph, reply, start, spySubjects } from './fixtures.ts';
import { issuePath, write, writeIssueAt, makeIssueSubject } from './kit.ts';
import type { Graph } from '../src/folder.ts';
import {
  closing,
  comment,
  fresh,
  readChecks,
  readTrace,
  say,
  services,
  takeStarts,
  world,
  makeTestEvent,
  driveStored,
} from './world.ts';
import { type SessionSpec } from '../src/schemas.ts';

const small = makeTestGraph('graph', { types: { run: '! grep -q TODO hello.txt' } });
const flow = {
  ...small.workflows.issue!,
  checks: [],
  on: { ...small.workflows.issue!.on, issues: { label: 'ready' } },
  steps: small.workflows.issue!.steps.map(s => ({ ...s, checks: [] })),
};
const asks = [start('s'), reply({ kind: 'ask', question: 'Continue?' })];

const setup = (sessions: number, holdSweep = false) => {
  const where = world();
  const graph = { ...small, workflows: { issue: flow }, limits: { ...small.limits, parallel: 1, sessions } };
  const opened: SessionSpec[] = [];
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const session = Layer.effect(
    Session,
    Effect.map(Session, s => ({
      open: (spec: SessionSpec, work: Parameters<typeof s.open>[1]) => {
        opened.push(spec);
        return holdSweep || opened.length === 1
          ? Stream.unwrap(
              Effect.as(
                Effect.promise(() => held),
                s.open(spec, work)
              )
            )
          : s.open(spec, work);
      },
    }))
  ).pipe(Layer.provide(replaySession([asks, asks])));
  const { promise: sweepHeld, resolve: releaseSweep } = Promise.withResolvers<void>();
  const looked: number[] = [];
  let listings = 0;
  let sweeping = false;
  const { promise: holding, resolve: hold } = Promise.withResolvers<void>();
  const tracker = (base: Layer.Layer<Subjects>) =>
    Layer.effect(
      Subjects,
      Effect.map(Subjects, s => ({
        ...s,
        find: filter =>
          Effect.suspend(() =>
            holdSweep && !sweeping && (sweeping = true)
              ? Effect.andThen(
                  Effect.andThen(
                    Effect.sync(hold),
                    Effect.promise(() => sweepHeld)
                  ),
                  s.find(filter)
                )
              : s.find(filter)
          ),
      }))
    ).pipe(
      Layer.provideMerge(
        spySubjects((tag, subject) => {
          if (tag === 'subjects.find') listings++;
          if (tag === 'subject.read' && subject) looked.push(Number(subject.id));
        })
      ),
      Layer.provideMerge(base)
    );
  let reads = 0;
  const store = Layer.effect(
    Store,
    Effect.map(Store, s => ({
      ...s,
      list: (...args) =>
        Effect.suspend(() => {
          reads++;
          return s.list(...args);
        }),
    }))
  ).pipe(Layer.provide(fileStore(where.data)));
  const layer = Layer.mergeAll(tracker(makeFolderLayer(where.tracker)), store, hostSandbox(where.origin), session);
  const drives = makeDrivePool();
  const slots = { sessions: makeSlots(), parallel: makeSlots() };
  const pass = (g: Graph = graph) =>
    Effect.runPromise(
      syncTracker(drives, fork => scanIssuesAndRunningRuns(g, fork, drives.gates)).pipe(
        Effect.provide(layer),
        Effect.provideService(slotsRef, slots)
      )
    );
  let firstPoll = true;
  const poll = () =>
    takeStarts(
      where,
      services(where, []).run,
      graph,
      instruction =>
        Effect.runPromise(
          syncTracker(drives, fork => runInstruction(graph, instruction, true, drives.gates, fork)).pipe(
            Effect.provide(layer),
            Effect.provideService(slotsRef, slots)
          )
        ),
      holdSweep && firstPoll
        ? async () => {
            firstPoll = false;
            await vi.waitFor(() => expect(drives.settled.length + opened.length).toBeGreaterThanOrEqual(2), {
              timeout: 20_000,
            });
            await Effect.runPromise(
              syncTracker(drives, fork =>
                Effect.all([7, 9].map(issue => syncIssue(graph, { issue, marked: true, fork })))
              ).pipe(Effect.provide(layer), Effect.provideService(slotsRef, slots))
            );
            await vi.waitFor(() => expect(opened).toHaveLength(2), { timeout: 20_000 });
          }
        : undefined
    );
  const runsOn = (n: number) =>
    Effect.runPromise(
      Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(n) })).pipe(Effect.provide(fileStore(where.data)))
    );
  const begin = async (n: number, g: Graph = graph) => {
    await takeStarts(where, services(where, []).run, g);
    await pass(g);
    return (await runsOn(n)).toSorted((a, b) => a.started.localeCompare(b.started)).at(-1)!;
  };
  const read = (id: string) => Effect.runPromise(Effect.flatMap(Store, s => s.get(id)).pipe(Effect.provide(layer)));
  const status = (id: string) => read(id).then(r => r?.status);
  const ask = (kind: 'comment' | 'label' = 'comment') => {
    writeIssueAt(
      issuePath(where.tracker, 9),
      `---\ntitle: Add a farewell\nstate: open\nauthor: morgan\nlabels: [${kind === 'label' ? 'ready' : ''}]\n---\n\nAdd bye.txt.\n`
    );
    say(
      where,
      kind === 'comment'
        ? comment(9, 'morgan', true, '/agent', '2026-10-16T00:01:00.000Z')
        : makeTestEvent({
            issue: 9,
            kind: 'label',
            label: 'ready',
            actor: 'morgan',
            trusted: true,
            at: '2026-10-16T00:01:00.000Z',
          })
    );
    writeIssueAt(issuePath(where.tracker, 9, 'labels.json'), JSON.stringify(kind === 'label' ? ['ready'] : []));
  };
  return {
    where,
    graph,
    opened,
    release,
    drives,
    pass,
    begin,
    runsOn,
    poll,
    read,
    status,
    ask,
    looked,
    releaseSweep,
    listings: () => listings,
    reads: () => reads,
    holding,
  };
};

const locks = (data: string) =>
  existsSync(join(data, '.locks')) ? readdirSync(join(data, '.locks')).filter(f => f.endsWith('.lock')) : [];

describe('loop drives', () => {
  it.each(['label'] as const)('hears a trusted %s before a long sweep ends and handles it once', async kind => {
    const loop = setup(2, true);
    let finished = false;
    const sweep = loop.pass().then(runs => {
      finished = true;
      return runs;
    });
    try {
      await loop.holding;
      loop.ask(kind);
      await loop.poll();
      await vi.waitFor(() => expect(loop.opened).toHaveLength(2), { timeout: 20_000 });
      const starts = () => Promise.all([7, 9].map(async n => (await loop.runsOn(n)).map(r => r.started)));
      const each = [['2026-10-16T00:00:00.000Z'], ['2026-10-16T00:01:00.000Z']];
      expect(await starts()).toEqual(each);
      const before = [...loop.looked];
      const listings = loop.listings();
      await loop.poll();
      expect([finished, loop.looked, loop.listings()]).toEqual([false, before, listings]);
      loop.releaseSweep();
      await sweep;
      await loop.pass();
      expect([await starts(), loop.opened.length]).toEqual([each, 2]);
      const [labelled] = await loop.runsOn(9);
      expect([
        readTrace(loop.where.data, labelled!.id).filter(t => 'applied' in t && t.applied.proposal.kind === 'react')
          .length,
        readFileSync(issuePath(loop.where.tracker, 9, 'reactions'), 'utf8'),
      ]).toEqual([0, 'eyes #9\n']);
    } finally {
      loop.releaseSweep();
      loop.release();
      await sweep;
      await loop.drives.stop();
    }
  });

  it('reads no landed pull request in a pass, however many issues it looks at', async () => {
    const loop = setup(4);
    const landed = [20, 21, 22, 23, 24, 25];
    try {
      for (const n of landed) {
        writeIssueAt(
          issuePath(loop.where.tracker, n),
          `---\ntitle: Landed ${n}\nstate: merged\nauthor: morgan\nlabels: []\n---\n`
        );
        write(loop.where.tracker, {
          [`${n}/pull.json`]: JSON.stringify({ branch: `agentgraph/${n - 10}`, base: 'main', head: `h${n}` }),
        });
        say(loop.where, { issue: n, kind: 'merged', actor: 'morgan', trusted: true, at: '2026-10-15T00:00:00.000Z' });
      }
      for (const n of [30, 31, 32, 33, 34, 35, 36, 37])
        writeIssueAt(
          issuePath(loop.where.tracker, n),
          `---\ntitle: Open ${n}\nstate: open\nauthor: morgan\nlabels: []\n---\n`
        );
      await loop.pass();
      expect(loop.looked.filter(n => landed.includes(n))).toEqual([]);
    } finally {
      loop.release();
      await loop.drives.stop();
    }
  });

  it('answers a second issue within a pass while a long drive holds the first', async () => {
    const loop = setup(2);
    try {
      const first = await loop.begin(7);
      await vi.waitFor(() => expect(loop.opened).toHaveLength(1), { timeout: 20_000 });
      loop.ask();
      const second = await loop.begin(9);
      await vi.waitFor(async () => expect(await loop.status(second!.id)).toBe('waiting'), { timeout: 20_000 });
      expect([
        readIssueNumber(first!.subject),
        readIssueNumber(second!.subject),
        await loop.status(first!.id),
        loop.opened.length,
      ]).toEqual([7, 9, 'running', 2]);
    } finally {
      loop.release();
      await loop.drives.stop();
    }
  });

  it('keeps a local run reachable by its tools after a watch host served the same data and stopped', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(findRunInstance(small, 'run-7'));
    await takeStarts(where, run, small);
    expect([...serving.values()].some(i => i.data === where.data)).toBe(true);
  });

  it('keeps a fallback listed while a second drive on the same data needs it after the first one ends', async () => {
    const where = world();
    const { run } = services(where, []);
    const { promise: held, resolve: hold } = Promise.withResolvers<void>();
    const { promise: ended, resolve: end } = Promise.withResolvers<void>();
    const second = run(
      useFallback(where.data)(
        Effect.gen(function* () {
          const { name } = yield* findRunInstance(small, 'run-7');
          hold();
          yield* Effect.promise(() => ended);
          return getServed().find(i => i.name === name)?.data;
        })
      )
    );
    await held;
    await run(useFallback(where.data)(findRunInstance(small, 'run-7')));
    end();
    expect(await second).toBe(where.data);
    await run(findRunInstance(small, 'run-7'));
    expect([...serving.values()].some(i => i.data === where.data)).toBe(false);
  });

  it('keeps limits.sessions across passes and drives a run once', async () => {
    const loop = setup(1);
    try {
      const first = await loop.begin(7);
      await vi.waitFor(() => expect(loop.opened).toHaveLength(1), { timeout: 20_000 });
      loop.ask();
      const second = await loop.begin(9);
      await loop.pass();
      const during = [
        loop.opened.length,
        [...loop.drives.drives].map(([id]) => id).toSorted(),
        await loop.status(second!.id),
      ];
      loop.release();
      await vi.waitFor(
        async () =>
          expect([await loop.status(first!.id), await loop.status(second!.id)]).toEqual(['waiting', 'waiting']),
        { timeout: 20_000 }
      );
      expect([during, loop.opened.length]).toEqual([[1, [first!.id, second!.id].toSorted(), 'running'], 2]);
    } finally {
      loop.release();
      await loop.drives.stop();
    }
  });

  it('routes a comment while every session slot is held', async () => {
    const loop = setup(1);
    const router = {
      ...flow,
      name: 'router',
      on: { issue_comment: {} },
      steps: [{ ...flow.steps[0]!, name: 'route', does: { agent: 'reviewer' } }],
    };
    const reviewer = loop.graph.agents.reviewer!;
    const routed = {
      ...loop.graph,
      workflows: { router, issue: flow },
      agents: { ...loop.graph.agents, reviewer: { ...reviewer, tools: [...reviewer.tools, 'workflow.tell'] } },
    };
    try {
      const first = await loop.begin(7);
      await vi.waitFor(() => expect(loop.opened).toHaveLength(1), { timeout: 20_000 });
      loop.ask();
      const second = await loop.begin(9, routed);
      await vi.waitFor(async () => expect(await loop.status(second!.id)).toBe('waiting'), { timeout: 10_000 });
      expect([second!.workflow, await loop.status(first!.id), loop.opened.length]).toEqual(['router', 'running', 2]);
    } finally {
      loop.release();
      await loop.drives.stop();
    }
  });

  it('lets a driven run hear a stop said while a pass skipped it', async () => {
    const loop = setup(2);
    try {
      const first = await loop.begin(7);
      await vi.waitFor(() => expect(loop.opened).toHaveLength(1), { timeout: 20_000 });
      say(loop.where, closing(7, new Date().toISOString()));
      await takeStarts(loop.where, services(loop.where, []).run, loop.graph);
      await loop.pass();
      const during = await loop.status(first!.id);
      loop.release();
      await vi.waitFor(async () => expect(await loop.status(first!.id)).not.toBe('running'), { timeout: 20_000 });
      await loop.pass();
      expect([during, await loop.status(first!.id)]).toEqual(['running', 'stopped']);
    } finally {
      loop.release();
      await loop.drives.stop();
    }
  });

  it('stops a queued run on a stop said while it waited for a permit, before any session', async () => {
    const loop = setup(1);
    try {
      await loop.begin(7);
      await vi.waitFor(() => expect(loop.opened).toHaveLength(1), { timeout: 20_000 });
      loop.ask();
      const second = await loop.begin(9);
      await vi.waitFor(() => expect(readTrace(loop.where.data, second!.id).some(t => 'prompt' in t)).toBe(true), {
        timeout: 20_000,
      });
      say(loop.where, closing(9, new Date().toISOString()));
      await takeStarts(loop.where, services(loop.where, []).run, loop.graph);
      loop.release();
      await vi.waitFor(() => expect(Effect.runSync(FiberMap.size(loop.drives.drives))).toBe(0), { timeout: 20_000 });
      expect([await loop.status(second!.id), loop.opened.length]).toEqual(['stopped', 1]);
    } finally {
      loop.release();
      await loop.drives.stop();
    }
  });

  it('runs the end checks a later graph owes in a pass with that graph', async () => {
    const loop = setup(1);
    const later: Graph = {
      ...loop.graph,
      sha: 'g2',
      checks: {
        ...loop.graph.checks,
        present: {
          name: 'present',
          path: 'checks/present.md',
          body: '',
          mode: 'warn',
          version: 'v2',
          run: 'echo present',
        },
      },
      workflows: { issue: { ...flow, checks: ['present'] } },
    };
    try {
      loop.release();
      loop.ask();
      const second = await loop.begin(9);
      await vi.waitFor(() => expect(Effect.runSync(FiberMap.size(loop.drives.drives))).toBe(0), { timeout: 20_000 });
      say(loop.where, closing(9, new Date().toISOString()));
      await takeStarts(loop.where, services(loop.where, []).run, loop.graph);
      await loop.pass(later);
      await vi.waitFor(() => expect(Effect.runSync(FiberMap.size(loop.drives.drives))).toBe(0), { timeout: 20_000 });
      expect([
        (await loop.read(second!.id))?.pendingChecks,
        readChecks(loop.where.data, second!.id).map(e => [e.check.check, e.version]),
      ]).toEqual([undefined, [['present', 'v2']]]);
    } finally {
      await loop.drives.stop();
    }
  });

  it('interrupts its drives on stop and leaves no run lock', async () => {
    const loop = setup(2);
    const first = await loop.begin(7);
    await vi.waitFor(() => expect(loop.opened).toHaveLength(1), { timeout: 20_000 });
    const held = locks(loop.where.data);
    await loop.drives.stop();
    expect([
      held,
      locks(loop.where.data),
      await loop.status(first!.id),
      Effect.runSync(FiberMap.size(loop.drives.drives)),
    ]).toEqual([[`${first!.id}.lock`], [], 'running', 0]);
  });

  it.each([
    [undefined, 4],
    [2, 2],
  ])('caps commands of two instances under a host limit of %s, each under its own', async (cap, peak) => {
    const host = cap === undefined ? undefined : makeSlots(cap);
    const live = { all: 0, first: 0 };
    const peaks = { all: 0, first: 0 };
    const work = (first: boolean) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          live.all++;
          if (first) live.first++;
          peaks.all = Math.max(peaks.all, live.all);
          peaks.first = Math.max(peaks.first, live.first);
        }),
        () => Effect.sleep(20),
        () =>
          Effect.sync(() => {
            live.all--;
            if (first) live.first--;
          })
      );
    await Promise.all(
      [1, 3].map(parallel =>
        Effect.runPromise(
          Effect.forEach(
            ['a', 'b', 'c'],
            () => waitForSlot({ ...small, limits: { ...small.limits, parallel } }, 'parallel')(work(parallel === 1)),
            { concurrency: 'unbounded' }
          ).pipe(Effect.provideService(slotsRef, { sessions: makeSlots(), parallel: host?.narrow() ?? makeSlots() }))
        )
      )
    );
    expect(peaks).toEqual({ all: peak, first: 1 });
  });

  it('gives a freed slot to the run furthest along, then to the one started first', async () => {
    const slots = makeSlots();
    const order: string[] = [];
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const queue = (name: string, stage: number, started: string) =>
      slots({ stage, started })(Effect.sync(() => order.push(name)));
    setTimeout(release, 20);
    await Effect.runPromise(
      Effect.all(
        [
          slots({ stage: 0, started: '' })(Effect.promise(() => held)),
          queue('new', 0, '2'),
          queue('late', 2, '3'),
          queue('early', 2, '1'),
          queue('newer', 0, '4'),
        ],
        { concurrency: 'unbounded' }
      )
    );
    expect(order).toEqual(['early', 'late', 'new', 'newer']);
  });

  it('gives a freed host slot to a later-stage command of an instance whose earlier one waited first', async () => {
    const host = makeSlots();
    const [busy, other] = [host.narrow(), host.narrow()];
    const order: string[] = [];
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const queue = (name: string, stage: number) => other({ stage, started: '' })(Effect.sync(() => order.push(name)));
    setTimeout(release, 20);
    await Effect.runPromise(
      Effect.all([busy({ stage: 0, started: '' })(Effect.promise(() => held)), queue('early', 0), queue('late', 3)], {
        concurrency: 'unbounded',
      })
    );
    expect(order).toEqual(['late', 'early']);
  });

  it('ranks a session by the step its run is at and its start, and work outside a drive first', async () => {
    const where = world();
    const ranks: unknown[] = [];
    const session = Layer.effect(
      Session,
      Effect.map(Session, s => ({
        open: (spec: SessionSpec, work: Parameters<typeof s.open>[1]) =>
          Stream.unwrap(Effect.map(slotRankRef, rank => (ranks.push(rank()), s.open(spec, work)))),
      }))
    ).pipe(Layer.provide(replaySession([asks])));
    const steps = [flow.steps[0]!, { ...flow.steps[0]!, name: 'second' }];
    const run = { ...fresh(), step: 'second' };
    await Effect.runPromise(
      driveStored({ ...flow, steps }, run, { ...small, workflows: { issue: { ...flow, steps } } }).pipe(
        Effect.provide(
          Layer.mergeAll(makeFolderLayer(where.tracker), fileStore(where.data), hostSandbox(where.origin), session)
        )
      )
    );
    expect([...ranks, Effect.runSync(slotRankRef)()]).toEqual([
      { stage: 1, started: run.started },
      { stage: Infinity, started: '' },
    ]);
  });
});
