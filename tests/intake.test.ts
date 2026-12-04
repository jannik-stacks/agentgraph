import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Event, WatchInstance } from '../src/plugin.ts';
import { makeIntake } from '../src/plugins/intake.ts';
import { pickReadyEvents, pollEvery, takeEachOnce } from '../src/plugins/poll.ts';
import { readFileUnder, writeFileUnder } from '../src/read.ts';
import { begin } from '../src/workflow.ts';
import { syncIssue } from '../src/run/sync.ts';
import { fakeCall, makeIssueSubject, makeTestContext, tmp } from './kit.ts';
import type { Run } from '../src/types.ts';
import { small } from './tick-fixtures.ts';
import { makeTestEvent, services, syncWithIntake, world } from './world.ts';

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const said = (n: number, ms: number) =>
  makeTestEvent({ id: `m${n}`, issue: 7, kind: 'comment', actor: 'morgan', trusted: true, at: ago(ms) });
const take = (dir: string, items: Event[], took: (m: Event, tried?: string) => Promise<string | boolean>) =>
  takeEachOnce(dir, items, { since: ago(300_000), key: m => m.id, take: took });
const readTaken = (dir: string) => JSON.parse(readFileSync(join(dir, 'taken.json'), 'utf8'));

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

  it('forgets a taken key older than since once no call offers it', async () => {
    const dir = tmp('take');
    await take(dir, [said(0, 3_600_000), said(9, 1000)], async () => true);
    await take(dir, [said(9, 1000)], async () => true);
    expect(Object.keys(readTaken(dir).taken)).toEqual(['m9']);
  });
});

describe('a tracker poll that takes what it reads', () => {
  it('delivers a held burst once and starts from it after the live run ends, past the lookback', async () => {
    const dir = tmp('poll-take');
    const files = {
      dir,
      read: (p: string) => readFileUnder(dir, p),
      write: (p: string, t: string) => writeFileUnder(dir, p, t),
    };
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
    const i: WatchInstance = {
      name: 'a',
      repo: 'o/r',
      every: 60,
      on: { issue: { issues: { label: 'go' } } },
      files,
      readEvents: since =>
        pickReadyEvents(
          dir,
          source.filter(m => m.at >= since),
          { debounceMs: 300 }
        ),
    };
    const { takeEvents } = makeIntake(
      () => async () => {},
      async () => 'agentgraph[bot]'
    );
    const context = { ...makeTestContext(), call, instances: [i] };
    const poll = pollEvery(
      dir,
      async since => {
        const events = await takeEvents(context, i, since);
        if (events.length) delivered.push(events.map(m => m.id));
      },
      { everyMs: 3_600_000, gapMs: 5, lookbackMs: 50 }
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    live = false;
    poll.poke();
    await vi.waitFor(() => expect(started).toHaveLength(1));
    await poll.stop();
    expect([delivered, started]).toEqual([[['l1', 'm2']], ['issue']]);
  });
});

const shape = (runs: Run[]) => runs.map(r => [r.workflow, r.step, r.status]);

describe('syncWithIntake', () => {
  it('runs the folder tracker intake, keeps its cursor in the plugin folder, then syncs as a plain sync does', async () => {
    const plain = world();
    const taken = world();
    const before = shape(await services(plain, []).run(syncIssue(small, { issue: 7 })));
    const after = shape(await syncWithIntake(taken, services(taken, []).run, small, { issue: 7 }));
    const cursor = readFileSync(join(taken.data, 'plugins', 'folder', basename(dirname(taken.data)), 'cursor'), 'utf8');
    expect([after, Number.isNaN(Date.parse(cursor))]).toEqual([before, false]);
  });
});
