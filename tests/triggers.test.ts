import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { syncIssue } from '../src/run/sync.ts';
import { Store } from '../src/store.ts';
import type { Event } from '../src/event.ts';
import { reply, start } from './fixtures.ts';
import { fresh, graph, makeTestEvent, say, services, world } from './world.ts';

const edited = (body: string, at: string): Event =>
  makeTestEvent({
    issue: 7,
    kind: 'comment',
    actor: 'morgan',
    trusted: true,
    at,
    comment: {
      id: 'c-edit',
      author: 'morgan',
      body,
      at: '2026-10-16T00:00:00.500Z',
      edited: at,
    },
  });

describe('triggers', () => {
  it('still accepts on: pull_request and starts nothing from it', async () => {
    const where = world();
    const merge = graph.workflows.merge!;
    expect(merge.on).toEqual({ pull_request: { branches: ['agentgraph/*'] } });
    const { specs, run } = services(where, []);
    expect(await run(syncIssue({ ...graph, workflows: { merge } }))).toEqual([]);
    expect(specs).toEqual([]);
  });

  it('still answers a waiting run with an edited comment', async () => {
    const where = world();
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    const waiting = {
      ...fresh(),
      status: 'waiting' as const,
      reason: 'Which greeting?',
      eventCursor: '2026-10-16T00:00:01.000Z',
    };
    await run(Effect.flatMap(Store, s => s.put(waiting)));
    say(where, edited('/agent use hi', '2026-10-16T00:00:05.000Z'));
    const [answered] = await run(syncIssue(graph, 7));
    expect(answered).toMatchObject({
      id: waiting.id,
      eventCursor: '2026-10-16T00:00:05.000Z',
    });
  });

  it.each(['/agent hello', '/agent:restart'])('starts or restarts nothing on an edited %s', async body => {
    const where = world();
    const { specs, run } = services(where, []);
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...fresh(),
          status: 'done',
          ended: '2026-10-16T00:00:02.000Z',
        })
      )
    );
    say(where, edited(body, '2026-10-16T00:00:05.000Z'));
    expect(await run(syncIssue(graph, 7, true))).toEqual([]);
    expect(await run(Effect.flatMap(Store, s => s.list({ issue: 7 })))).toHaveLength(1);
    expect(specs).toEqual([]);
  });
});
