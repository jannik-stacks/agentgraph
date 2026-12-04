import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Event, makePluginFiles } from '../src/plugin.ts';
import { runInstanceIntake } from '../src/plugins/intake.ts';
import { syncIssue } from '../src/run/sync.ts';
import { runTrackerIntake, type ServedInstance } from '../src/run/watch.ts';
import type { Run } from '../src/types.ts';
import { small } from './tick-fixtures.ts';
import { makeTestEvent, removeAfter, services, syncWithIntake, world } from './world.ts';

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const makeIntake = (events: Event[]) => {
  const data = mkdtempSync(join(tmpdir(), 'agentgraph-intake-'));
  removeAfter(data);
  const reads: string[] = [];
  const files = makePluginFiles(data, 'folder');
  const served: ServedInstance = {
    name: 'a',
    repo: 'acme/app',
    every: 5,
    data,
    graph: small,
    tracker: 'folder',
    watches: {},
    readEvents: async since => (reads.push(since), events.filter(m => m.at >= since)),
    drive: async () => [],
    lap: () => {},
    sweep: () => {},
  };
  const pass = (take: (m: Event) => Promise<boolean>) =>
    runTrackerIntake(served, async ({ instances }) => {
      for (const i of instances) await runInstanceIntake(i, take);
    });
  return { files, reads, pass };
};

describe('runTrackerIntake', () => {
  it('reads from its cursor minus the overlap and offers an event again only until one pass takes it', async () => {
    const events = [1, 2].map(n =>
      makeTestEvent({ id: `m${n}`, issue: 7, kind: 'comment', actor: 'morgan', trusted: true, at: ago(60_000 * n) })
    );
    const { files, reads, pass } = makeIntake(events);
    const offered: string[] = [];
    const take = async (m: Event) => (offered.push(m.id), m.id === 'm1');
    const before = Date.now();
    await pass(take);
    await pass(take);
    const cursor = Date.parse((await files.read('intake/cursor'))!);
    expect(offered).toEqual(['m1', 'm2', 'm2']);
    expect(Date.parse(reads[0]!)).toBeGreaterThanOrEqual(before - 600_000);
    expect(Date.parse(reads[0]!)).toBeLessThan(before - 300_000);
    expect(Date.parse(reads[1]!)).toBeGreaterThanOrEqual(before - 300_000);
    expect(cursor).toBeGreaterThanOrEqual(before);
    expect(readFileSync(join(files.dir, 'intake/handled.jsonl'), 'utf8')).toBe(
      `${JSON.stringify({ key: '7:comment:m1', at: events[0]!.at })}\n`
    );
  });

  it('drops ledger rows older than what it reads', async () => {
    const { files, pass } = makeIntake([]);
    const old = { key: '7:comment:m0', at: ago(3_600_000) };
    const recent = { key: '7:comment:m9', at: ago(1000) };
    await files.write('intake/handled.jsonl', [old, recent].map(h => `${JSON.stringify(h)}\n`).join(''));
    await pass(async () => true);
    expect(await files.read('intake/handled.jsonl')).toBe(`${JSON.stringify(recent)}\n`);
  });
});

const shape = (runs: Run[]) => runs.map(r => [r.workflow, r.step, r.status]);

describe('syncWithIntake', () => {
  it('runs the folder tracker intake, keeps its cursor in the plugin folder, then syncs as a plain sync does', async () => {
    const plain = world();
    const taken = world();
    const before = shape(await services(plain, []).run(syncIssue(small, { issue: 7 })));
    const after = shape(await syncWithIntake(taken, services(taken, []).run, small, { issue: 7 }));
    const cursor = readFileSync(join(taken.data, 'plugins', 'folder', 'intake', 'cursor'), 'utf8');
    expect([after, Number.isNaN(Date.parse(cursor))]).toEqual([before, false]);
  });
});
