import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncIssue } from '../src/run/sync.ts';
import { Store } from '../src/store.ts';
import { appendIssueAt, issuePath } from './kit.ts';
import { takeStarts, type world, comment, readTrace } from './world.ts';
import { merging, waiting } from './tick-fixtures.ts';
import { makeRemarkSetup as setup, readRemarkBodies as readBodies } from './sync-remarks-fixtures.ts';

const command = (where: ReturnType<typeof world>, body: string) =>
  appendIssueAt(
    issuePath(where.tracker, 7, 'events.jsonl'),
    `${JSON.stringify(comment(7, 'morgan', true, body, '2026-10-16T00:00:05.000Z'))}\n`
  );

describe('an /agent command comment in the folder', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-16T00:10:00.000Z') }));
  afterEach(() => void vi.useRealTimers());

  it('reaches the engine through the comments plugin', async () => {
    const { where, run } = setup();
    await run(waiting(where));
    command(where, '/agent:stop enough');
    await takeStarts(where, run, merging);
    const calls = readTrace(where.data, 'run-7').flatMap(t => ('call' in t ? [t.call] : []));
    expect(calls).toMatchObject([{ verb: 'stop', input: { why: 'enough' }, source: { origin: 'comments' } }]);
    await run(syncIssue(merging, { issue: 7, marked: true }));
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ status: 'stopped' });
  });

  it('posts a refused command once', async () => {
    const { where, run } = setup();
    await run(waiting(where));
    command(where, '/agent:frobnicate');
    await takeStarts(where, run, merging);
    await takeStarts(where, run, merging);
    expect(readBodies(where, 7).filter(b => b.startsWith('frobnicate is not a verb'))).toHaveLength(1);
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ status: 'waiting' });
  });
});
