import type { Issue } from '../src/event.ts';
import { runFollow, runCatchUp } from '../src/run/pull/follow.ts';
import { Effect, Schema } from 'effect';
import { beforeAll, expect, it } from 'vitest';
import { Checkpoint } from '../src/record.ts';
import { runSteps } from '../src/run/steps.ts';
import { syncIssue } from '../src/run/sync.ts';
import { Store } from '../src/store.ts';
import { transition } from '../src/workflow.ts';
import { addTestHook, fakeDocker, makeCliCall, reply, start } from './fixtures.ts';
import { queueVerbCall } from '../src/run/start.ts';
import { driveStored, fresh, graph, services, w, world } from './world.ts';

beforeAll(() => fakeDocker().restore);

it('keeps overlapping refusals across restarts and releases on sync without an answer', async () => {
  const where = world();
  const { run, specs, commands } = services(where, [[start('done'), reply({ kind: 'ask', question: 'Done?' })]]);
  let first = true;
  let second = true;
  const checked = addTestHook(
    addTestHook(graph, { name: 'first', on: { session: () => (first ? { wait: 'first reason' } : undefined) } }),
    { name: 'second', on: { session: () => (second ? { wait: 'second reason' } : undefined) } }
  );
  const initial = {
    ...fresh(),
    tries: 1,
    rounds: { review: 1 },
    feedback: 'keep this',
    answers: [{ question: 'Which?', answer: 'that' }],
  };
  const waited = await run(driveStored(w, initial, checked));
  const restarted = (await run(Effect.flatMap(Store, s => s.get(initial.id))))!;
  expect([waited.waiting, specs.length, commands.length]).toEqual([{ why: 'second reason; first reason' }, 0, 0]);
  first = false;
  const still = await run(runSteps(w, restarted, checked));
  expect(still).toMatchObject({
    status: 'waiting',
    waiting: { why: 'second reason' },
    tries: 1,
    rounds: initial.rounds,
    feedback: initial.feedback,
    answers: initial.answers,
  });
  second = false;
  await run(syncIssue(checked, { issue: 7, marked: true }));
  const released = await run(Effect.flatMap(Store, s => s.get(initial.id)));
  expect([released?.reason, released?.waiting, released?.answers, specs.length]).toEqual([
    'Done?',
    undefined,
    initial.answers,
    1,
  ]);
});

it('restores human step entry and preserves input and counters when checks pass', async () => {
  const where = world();
  const { run, specs } = services(where, []);
  const waiting = {
    ...fresh(),
    step: 'merge',
    status: 'waiting' as const,
    waiting: { why: 'blocked' },
    tries: 3,
    rounds: { review: 2 },
    feedback: 'keep',
    answers: [{ question: 'Which?', answer: 'that' }],
  };
  const answered = transition(w, waiting, { kind: 'answer', text: 'extra input' });
  expect(answered.waiting).toEqual({ why: 'blocked' });
  const released = await run(driveStored(w, answered, graph));
  const { waiting: _, ...expected } = answered;
  expect(released).toMatchObject(expected);
  expect(released.waiting).toBeUndefined();
  expect(specs).toHaveLength(0);
});

it('accepts stop while a check refuses and decodes the wait checkpoint without an owner', async () => {
  const where = world();
  const { run, specs } = services(where, []);
  const checked = addTestHook(graph, { name: 'blocked', on: { session: () => ({ wait: 'blocked' }) } });
  const waited = await run(driveStored(w, fresh(), checked));
  const checkpoint = Schema.decodeUnknownSync(Checkpoint)(waited);
  await run(queueVerbCall(waited, makeCliCall('stop', { run: waited.id, issue: 7, input: { why: 'enough' } })));
  const stopped = await run(runSteps(w, waited, checked));
  expect([checkpoint.waiting, stopped.status, stopped.reason, specs.length]).toEqual([
    { why: 'blocked' },
    'stopped',
    'enough',
    0,
  ]);
});

it('rechecks refusal under the lock before following a moved base into a checkout', async () => {
  const where = world();
  const { run, specs } = services(where, []);
  const checked = addTestHook(graph, { name: 'blocked', on: { session: () => ({ wait: 'blocked' }) } });
  const initial = { ...fresh(), stackBase: { pull: 8, branch: 'parent', sha: 'old' } };
  const parent: Issue = {
    number: 8,
    title: 'Parent',
    body: '',
    state: 'open',
    labels: [],
    author: 'morgan',
    url: 'https://example.com/8',
    pull: { branch: 'parent', base: 'main', head: 'new' },
  };
  await run(Effect.flatMap(Store, s => s.put(initial)));
  await run(runFollow(w, initial, [parent], checked));
  const waited = await run(Effect.flatMap(Store, s => s.get(initial.id)));
  expect([waited?.status, waited?.waiting, waited?.checkout, specs.length]).toEqual([
    'waiting',
    { why: 'blocked' },
    undefined,
    0,
  ]);
});

it('rechecks refusal before review catch-up checks out a workspace', async () => {
  const where = world();
  const { run, specs } = services(where, []);
  const checked = addTestHook(graph, { name: 'blocked', on: { session: () => ({ wait: 'blocked' }) } });
  const initial = { ...fresh(), step: 'merge', status: 'waiting' as const, feedback: 'keep' };
  await run(Effect.flatMap(Store, s => s.put(initial)));
  await run(
    Effect.scoped(
      Effect.andThen(
        Effect.flatMap(Store, s => s.lock(initial.id)),
        runCatchUp(w, initial, checked, { branch: 'agentgraph/7', base: 'main', head: 'new' })
      )
    )
  );
  const waited = await run(Effect.flatMap(Store, s => s.get(initial.id)));
  expect([waited?.status, waited?.waiting, waited?.feedback, waited?.checkout, specs.length]).toEqual([
    'waiting',
    { why: 'blocked' },
    'keep',
    undefined,
    0,
  ]);
});
