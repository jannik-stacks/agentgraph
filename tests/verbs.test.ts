import { Effect, Layer, Stream } from 'effect';
import { describe, expect, it } from 'vitest';
import { syncIssue } from '../src/run/sync.ts';
import { Tracker } from '../src/tracker.ts';
import { folderTracker } from '../src/plugins/folder.ts';
import type { Sandbox } from '../src/sandbox.ts';
import { Session } from '../src/session.ts';
import { fileStore, Store } from '../src/store.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { replaySession } from './doubles/session.ts';
import { reply, start } from './fixtures.ts';
import { readTrace, world } from './world.ts';
import { small } from './tick-fixtures.ts';
import type { SessionSpec } from '../src/types.ts';

const asks = (id: string) => [start(id), reply({ kind: 'ask', question: 'Continue?' })];
const stopAt = '2026-10-16T00:00:05.000Z';

const replayStop = Effect.gen(function* () {
  const tracker = yield* Tracker;
  return yield* syncIssue(small, 7).pipe(
    Effect.provideService(Tracker, { ...tracker, since: () => Stream.filter(tracker.since(''), m => m.at === stopAt) })
  );
});

const makeEngine = (where: ReturnType<typeof world>, during: (spec: SessionSpec) => boolean) => {
  const base = Layer.mergeAll(folderTracker(where.tracker), fileStore(where.data), hostSandbox(where.origin));
  const session = Layer.effect(
    Session,
    Effect.gen(function* () {
      const context = yield* Effect.context<Tracker | Store | Sandbox | Session>();
      const s = yield* Session;
      return {
        open: (spec: SessionSpec) =>
          during(spec)
            ? Stream.unwrap(Effect.as(Effect.provide(replayStop, context).pipe(Effect.orDie), s.open(spec)))
            : s.open(spec),
      };
    })
  ).pipe(Layer.provide(Layer.mergeAll(base, replaySession([asks('a'), asks('b')]))));
  const layer = Layer.mergeAll(base, session);
  return <A, E>(effect: Effect.Effect<A, E, Tracker | Store | Session | Sandbox>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer)));
};

const stops = (data: string, id: string) =>
  readTrace(data, id).filter(t => 'outcome' in t && t.outcome.kind === 'stop').length;

describe('verbs', () => {
  it.each(['sync', 'attempt'])('replays an old stop after a replacement started, in %s', async mode => {
    const where = world();
    const replayed: string[] = [];
    const run = makeEngine(where, spec => {
      const now = mode === 'attempt' && spec.prompt.includes('go again') && !replayed.length;
      if (now) replayed.push(spec.prompt);
      return now;
    });
    await run(syncIssue(small, 7));
    where.human('/agent:stop', stopAt);
    await run(syncIssue(small, 7));
    where.human('/agent go again', '2026-10-16T00:00:10.000Z');
    await run(syncIssue(small, 7));
    if (mode === 'sync') await run(replayStop);
    const runs = await run(Effect.flatMap(Store, s => s.list({ issue: 7 })));
    const [first, second] = runs.toSorted((a, b) => a.started.localeCompare(b.started));
    expect({
      replayed: replayed.length,
      runs: runs.length,
      first: [first?.status, stops(where.data, first!.id)],
      second: [second?.status, stops(where.data, second!.id)],
    }).toEqual({
      replayed: mode === 'attempt' ? 1 : 0,
      runs: 2,
      first: ['stopped', 1],
      second: ['waiting', 0],
    });
  });
});
