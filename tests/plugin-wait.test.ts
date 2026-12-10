import type { Issue } from '../src/plugins/events.ts';
import { runFollow, runCatchUp } from '../src/run/pull/follow.ts';
import { Effect, Schema } from 'effect';
import { beforeAll, expect, it } from 'vitest';
import { runAdmission } from '../src/run/settle.ts';
import { myFolder } from '../examples/plugins/trackers/my-folder.ts';
import { engine } from '../src/requests.ts';
import { makePluginFiles } from '../src/plugin.ts';
import { appendIssueAt, issuePath, writeIssueAt } from './kit.ts';
import { Checkpoint } from '../src/record.ts';
import { runSteps } from '../src/run/steps.ts';
import { syncIssue } from '../src/run/sync.ts';
import { Store } from '../src/store.ts';
import { transition } from '../src/workflow.ts';
import { addTestHook, fakeDocker, makeCliCall, reply, start } from './fixtures.ts';
import { queueVerbCall } from '../src/run/events.ts';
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
  const { run: still } = await run(runSteps(w, restarted, checked));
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
  const { run: stopped } = await run(runSteps(w, waited, checked));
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
    undefined,
    'keep',
    undefined,
    0,
  ]);
});

it.each([
  { step: 'merge' },
  { reason: 'Which file?' },
  { reason: '' },
  { waiting: { on: 'run' as const, id: 'child' }, reason: 'Child is working' },
  { waiting: { on: 'engine' as const }, retried: true as const, reason: 'Retry later' },
])('preserves an existing wait during base-follow admission and release: %j', async held => {
  const where = world();
  const { run, specs } = services(where, []);
  let blocked = true;
  const checked = addTestHook(graph, {
    name: 'blocked',
    on: { session: () => (blocked ? { wait: 'blocked' } : undefined) },
  });
  const initial = {
    ...fresh(),
    status: 'waiting' as const,
    ...held,
    stackBase: { pull: 8, branch: 'parent', sha: 'old' },
  };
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
  const refused = (await run(Effect.flatMap(Store, s => s.get(initial.id))))!;
  blocked = false;
  const released = await run(runAdmission(checked, refused));
  expect(refused).toMatchObject(initial);
  expect([refused.waiting, released.run.waiting, released.run.status, specs.length]).toEqual([
    initial.waiting,
    initial.waiting,
    'waiting',
    0,
  ]);
});

it('keeps a parent waiting while its child is blocked by a plugin', async () => {
  const where = world();
  const { run, specs } = services(where, []);
  const checked = addTestHook(graph, { name: 'blocked', on: { session: () => ({ wait: 'blocked' }) } });
  const parent = { ...fresh(), id: 'parent', status: 'waiting' as const, waiting: { on: 'run' as const, id: 'child' } };
  const child = { ...fresh(), id: 'child', parent: parent.id, status: 'waiting' as const, waiting: { why: 'blocked' } };
  await run(Effect.flatMap(Store, s => Effect.andThen(s.put(parent), s.put(child))));
  await run(syncIssue(checked, { issue: 7, marked: true }));
  const stored = await run(Effect.flatMap(Store, s => s.get(parent.id)));
  expect([stored, specs.length]).toEqual([parent, 0]);
});

it('applies a plugin stop even when another plugin refuses admission', async () => {
  const where = world();
  const { run, specs } = services(where, []);
  const checked = addTestHook(addTestHook(graph, { name: 'blocked', on: { session: () => ({ wait: 'blocked' }) } }), {
    name: 'stopper',
    on: { session: () => ({ call: { verb: 'stop', input: { why: 'enough' } } }) },
  });
  const stopped = await run(driveStored(w, fresh(), checked));
  expect([stopped.status, stopped.reason, stopped.waiting, specs.length]).toEqual(['stopped', 'enough', undefined, 0]);
});

it('checks dependency ordering through the documented tracker wrapper', async () => {
  const where = world();
  appendIssueAt(issuePath(where.tracker, 7), '\nDepends on #8\n');
  writeIssueAt(
    issuePath(where.tracker, 8),
    '---\ntitle: Dependency\nstate: open\nauthor: morgan\n---\n\nFinish first.\n'
  );
  const plugin = myFolder();
  const result = await plugin.on!.session!(
    { run: { id: 'run-7', instance: 'app' }, spend: { usd: 0, input: 0, output: 0 }, minutes: 1 },
    {
      caller: 'engine',
      operation: 'test',
      subject: { plugin: 'my-folder', id: '7' },
      tracker: { plugin: 'my-folder', dir: where.tracker },
      settings: undefined,
      env: {},
      files: makePluginFiles(where.data, 'my-folder'),
      log: () => {},
      signal: new AbortController().signal,
      call: async request => {
        if (request._tag === engine.readInstances._tag)
          return [{ name: 'app', branches: { issue: 'agentgraph/{issue}' } }] as never;
        if (request._tag === engine.readRun._tag) return { run: fresh() } as never;
        throw new Error(`unexpected request ${request._tag}`);
      },
    }
  );
  expect(result).toEqual({ wait: 'until #8 closes' });
});
