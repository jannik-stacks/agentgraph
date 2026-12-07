import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { Event } from '../src/plugins/events.ts';
import { scanIssuesAndRunningRuns } from '../src/run/scan.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { engine } from '../src/requests.ts';
import { Store } from '../src/store.ts';
import { writeRun } from '../src/run/settle.ts';
import { Checkpoint, type Run } from '../src/record.ts';
import { addTestHook, makeTestGraph, reply, start, wrote } from './fixtures.ts';
import { callAs, issuePath, makeIssueSubject, write, writeIssueAt } from './kit.ts';
import { comment, fresh, makeTestEvent, pull, push, say, services, takeStarts, world } from './world.ts';

const small = makeTestGraph('graph', {
  types: { run: '! grep -q TODO hello.txt' },
});
const implement = { ...small.workflows.issue!.steps[0]!, checks: [] };
const flow = {
  ...small.workflows.issue!,
  checks: [],
  on: { issue_comment: {}, issues: { label: 'agent:ready' } },
  steps: [{ ...implement, name: 'plan' }, implement],
};
const graph = { ...small, workflows: { issue: flow } };
const ended = (id: string, at: string) => ({ ...fresh(), id, status: 'done' as const, ended: at });
const asks = (session: string, question: string) => [start(session), reply({ kind: 'ask', question })];

it('still restores a parked checkpoint but refuses execution when its definition was lost', async () => {
  const where = world();
  writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
  say(where, {
    issue: 7,
    kind: 'label',
    label: 'agent:ready',
    actor: 'morgan',
    trusted: true,
    at: '2026-10-16T00:00:03.000Z',
  });
  const first = services(where, [
    [start('a'), wrote('hello.txt', 'hello\n'), reply(push, pull)],
    asks('b', 'Hello or hi?'),
  ]);
  await takeStarts(where, first.run, graph);
  const [asked] = await first.run(scanIssuesAndRunningRuns(graph));
  expect(asked).toMatchObject({ step: 'implement', status: 'waiting' });
  const published = JSON.parse(readFileSync(issuePath(where.tracker, 7, 'runs.json'), 'utf8')) as object[];
  expect(published.map(r => Object.keys(r).filter(k => !Object.hasOwn(Checkpoint.fields, k)))).toEqual([[]]);

  rmSync(where.data, { recursive: true });
  mkdirSync(where.data);
  say(where, comment(7, 'morgan', true, '/agent hello', '2099-01-01T00:00:01.000Z'));
  const { specs, run } = services(where, [asks('c', 'Which file?')]);
  await takeStarts(where, run, graph);
  await expect(run(scanIssuesAndRunningRuns(graph))).rejects.toThrow('saved workflow definition is missing');

  const runs = await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })));
  const said = (n: number) =>
    readFileSync(issuePath(where.tracker, n, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap(line => (JSON.parse(line) as Event).comment?.body.split('\n')[0] ?? []);
  expect([runs.map(r => [r.id, r.step, r.status, r.answers]), specs.map(s => s.resume), said(7), said(8)]).toEqual([
    [[asked!.id, 'implement', 'waiting', undefined]],
    [],
    ['/agent hello', expect.stringContaining('saved workflow definition is missing')],
    ['@morgan Hello or hi?'],
  ]);
});

it('skips a given record that does not decode, and replaces a stored one that does not decode', async () => {
  const where = world();
  writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
  const parked = {
    ...fresh(),
    status: 'waiting' as const,
    reason: 'Hello or hi?',
  };
  write(where.tracker, {
    '7/runs.json': JSON.stringify([{ ...parked, id: 'bad', status: 'asking' }, parked]),
  });
  write(where.data, {
    [`${parked.id}/run.json`]: JSON.stringify({ ...parked, tries: -1 }),
  });
  const { specs, run } = services(where, []);
  await takeStarts(where, run, graph);
  await expect(run(scanIssuesAndRunningRuns(graph))).rejects.toThrow('saved workflow definition is missing');
  const runs = await run(Effect.flatMap(Store, s => s.listRecords()));
  expect(runs.map(run => run.definition)).toEqual([undefined]);
  expect([runs.map(r => [r.id, r.status, r.tries]), specs.length]).toEqual([[[parked.id, 'waiting', 0]], 0]);
});

it('publishes the newest ended run and ended runs with pending checks, at their real end time', async () => {
  const where = world();
  say(where, {
    issue: 7,
    kind: 'label',
    label: 'agent:ready',
    actor: 'morgan',
    trusted: true,
    at: '2026-10-16T00:00:03.000Z',
  });
  const oldest = ended('issue-7-1', '2026-10-16T00:00:04.000Z');
  const checking = { ...ended('issue-7-2', '2026-10-16T00:00:05.000Z'), pendingChecks: ['ci'] };
  const { ended: _, ...newer } = ended('issue-7-3', '2026-10-16T00:00:06.000Z');
  const held = {
    ...fresh(),
    id: 'issue-8-1',
    subject: makeIssueSubject(8),
    status: 'waiting' as const,
    waiting: { why: 'token abc' },
  };
  writeIssueAt(issuePath(where.tracker, 8), '---\ntitle: Review\nstate: open\nauthor: morgan\nlabels: []\n---\n');
  const checked = addTestHook(graph, {
    name: 'review',
    on: { session: ({ run }: { run: { id: string } }) => (run.id === held.id ? { wait: 'token abc' } : undefined) },
  });
  const first = services(where, []);
  await first.run(Effect.flatMap(Store, s => Effect.andThen(s.put(oldest), s.put(checking))));
  await first.run(Effect.andThen(writeRun(checked, newer), writeRun(checked, held)));
  const published = [7, 8].flatMap(
    n => JSON.parse(readFileSync(issuePath(where.tracker, n, 'runs.json'), 'utf8')) as Run[]
  );

  rmSync(where.data, { recursive: true });
  mkdirSync(where.data);
  const { specs, run } = services(where, []);
  await takeStarts(where, run, checked);
  await expect(run(scanIssuesAndRunningRuns(checked))).rejects.toThrow('saved workflow definition is missing');
  const runs = await run(Effect.flatMap(Store, s => s.listRecords()));
  expect([
    published.map(r => [r.id, r.waiting]).toSorted(),
    runs.map(r => [r.id, r.status, r.ended]).toSorted(),
    specs.length,
  ]).toEqual([
    [
      [checking.id, undefined],
      [newer.id, undefined],
      [held.id, { why: '' }],
    ],
    published.map(r => [r.id, r.status, r.ended]).toSorted(),
    0,
  ]);
  expect(published.find(r => r.id === newer.id)?.ended).toBeTypeOf('string');
});

it('does not start runs from triggers while the tracker cannot give back its runs', async () => {
  const where = world();
  const ready = makeTestEvent({
    issue: 7,
    kind: 'label',
    label: 'agent:ready',
    actor: 'morgan',
    trusted: true,
    at: '2026-10-16T00:00:03.000Z',
  });
  say(where, ready);
  write(where.tracker, { '7/runs.json': '[' });
  const { specs, run } = services(where, []);
  await expect(takeStarts(where, run, graph)).rejects.toThrow('could not give back its runs');
  await run(scanIssuesAndRunningRuns(graph));
  const runs = await run(Effect.flatMap(Store, s => s.listRecords()));
  expect([runs, specs.length]).toEqual([[], 0]);
});

const serveBare = (where: ReturnType<typeof world>, tracker = 'folder') => {
  const watching = makeWatchHost();
  const name = basename(dirname(where.data));
  const hook = Promise.withResolvers<void>();
  const serving = watching.serve({
    name,
    repo: 'acme/app',
    every: Infinity,
    data: where.data,
    graph,
    tracker,
    instancesChanged: { [tracker]: () => hook.promise },
    drive: async () => [],
  });
  return { watching, name, serving, hook };
};

it('completes a restore that stopped halfway on the next attempt, and refuses to call it done before', async () => {
  const where = world();
  const a = { ...fresh(), id: 'issue-7-1', status: 'waiting' as const, reason: 'one' };
  const b = { ...a, id: 'issue-7-2', reason: 'two' };
  const { watching, name, serving, hook } = serveBare(where);
  const { run } = services(where, []);
  const restore = () => callAs('folder')(engine.restoreRuns, { instance: name, runs: [a, b] });
  const held = await run(
    Effect.scoped(
      Effect.flatMap(
        Effect.flatMap(Store, s => s.lock(b.id)),
        () =>
          Effect.promise(() =>
            restore().then(
              () => 'done',
              (e: { reason?: string }) => e.reason ?? 'failed'
            )
          )
      )
    )
  );
  const middle = await run(Effect.flatMap(Store, s => s.listRecords()));
  await restore();
  const ids = async () => (await run(Effect.flatMap(Store, s => s.listRecords()))).map(r => r.id).toSorted();
  hook.resolve();
  await serving;
  await watching.stop();
  expect([held, middle.map(r => r.id), await ids()]).toEqual([expect.stringContaining(b.id), [a.id], [a.id, b.id]]);
});

it('does not read the tracker checkpoints while the store holds runs', async () => {
  const where = world();
  writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
  say(where, {
    issue: 7,
    kind: 'label',
    label: 'agent:ready',
    actor: 'morgan',
    trusted: true,
    at: '2026-10-16T00:00:03.000Z',
  });
  const first = services(where, [
    [start('a'), wrote('hello.txt', 'hello\n'), reply(push, pull)],
    asks('b', 'Hello or hi?'),
  ]);
  await takeStarts(where, first.run, graph);
  await first.run(scanIssuesAndRunningRuns(graph));
  writeFileSync(issuePath(where.tracker, 7, 'runs.json'), '[');
  say(where, comment(7, 'morgan', true, '/agent hello', '2099-01-01T00:00:01.000Z'));
  const { run } = services(where, [asks('c', 'Which file?')]);
  await takeStarts(where, run, graph);
  await run(scanIssuesAndRunningRuns(graph));
  const runs = await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })));
  expect(runs.map(r => [r.step, r.status, r.answers])).toEqual([
    ['implement', 'waiting', [{ question: 'Hello or hi?', answer: 'hello' }]],
  ]);
});

it('refuses a start from a plugin, naming the instance and the plugin, until the tracker plugin has answered its first instances.changed', async () => {
  const where = world();
  const { watching, name, serving, hook } = serveBare(where);
  const start = () => callAs('schedule')(engine.startRun, { instance: name, workflow: 'issue', subject: '7' });
  const early = await start().then(
    () => 'started',
    (e: { reason?: string }) => e.reason
  );
  hook.resolve();
  await serving;
  const late = await start().then(
    () => 'started',
    (e: { reason?: string }) => e.reason
  );
  await watching.stop();
  expect([early, late]).toEqual([
    `instance ${name} is not ready yet: plugin folder has not answered instances.changed`,
    expect.not.stringContaining('not ready'),
  ]);
});

it('takes a start from the tracker plugin during its own first instances.changed', async () => {
  const where = world();
  const { watching, name, serving, hook } = serveBare(where);
  const start = () => callAs('folder')(engine.startRun, { instance: name, workflow: 'issue', subject: '7' });
  const early = await start().then(
    () => 'started',
    (e: { reason?: string }) => e.reason
  );
  hook.resolve();
  await serving;
  await watching.stop();
  expect(early).toBe('start changed no run');
});

it('fails the instance start while the tracker cannot give back its runs, and restores on the next try', async () => {
  const where = world();
  writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
  const parked = { ...fresh(), status: 'waiting' as const, reason: 'Hello or hi?' };
  writeFileSync(issuePath(where.tracker, 7, 'runs.json'), '[');
  const { run } = services(where, []);
  const failed = await takeStarts(where, run, graph).then(
    () => 'served',
    (e: Error) => e.message
  );
  writeFileSync(issuePath(where.tracker, 7, 'runs.json'), JSON.stringify([parked]));
  await takeStarts(where, run, graph);
  const runs = await run(Effect.flatMap(Store, s => s.listRecords()));
  expect([failed, runs.map(r => r.id)]).toEqual([expect.stringContaining('could not give back its runs'), [parked.id]]);
});
