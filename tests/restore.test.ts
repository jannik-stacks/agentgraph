import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { Event } from '../src/event.ts';
import { appendInboxEvents } from '../src/run/inbox.ts';
import { scanInbox, scanIssuesAndRunningRuns } from '../src/run/scan.ts';
import { Store } from '../src/store.ts';
import { writeStatus } from '../src/run/settle.ts';
import { Checkpoint, type Run } from '../src/types.ts';
import { makeTestGraph, reply, start, wrote } from './fixtures.ts';
import { issuePath, makeIssueSubject, write, writeIssueAt } from './kit.ts';
import { comment, fresh, makeTestEvent, pull, push, say, services, takeIntake, world } from './world.ts';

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
const ended = (id: string, at: string) => ({ ...fresh(), id, status: 'done' as const, eventCursor: at, ended: at });
const asks = (session: string, question: string) => [start(session), reply({ kind: 'ask', question })];

it('rebuilds a parked run from the tracker after the data folder is lost, and goes on at its step', async () => {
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
  await takeIntake(where, first.run, graph);
  const [asked] = await first.run(scanIssuesAndRunningRuns(graph));
  expect(asked).toMatchObject({ step: 'implement', status: 'waiting' });
  const published = JSON.parse(readFileSync(issuePath(where.tracker, 7, 'runs.json'), 'utf8')) as object[];
  expect(published.map(r => Object.keys(r).filter(k => !Object.hasOwn(Checkpoint.fields, k)))).toEqual([[]]);

  rmSync(where.data, { recursive: true });
  mkdirSync(where.data);
  say(where, comment(7, 'morgan', true, '/agent hello', '2099-01-01T00:00:01.000Z'));
  const { specs, run } = services(where, [asks('c', 'Which file?')]);
  await run(scanIssuesAndRunningRuns(graph));

  const runs = await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })));
  const said = (n: number) =>
    readFileSync(issuePath(where.tracker, n, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap(line => (JSON.parse(line) as Event).comment?.body.split('\n')[0] ?? []);
  expect([runs.map(r => [r.id, r.step, r.status, r.answers]), specs.map(s => s.resume), said(7), said(8)]).toEqual([
    [[asked!.id, 'implement', 'waiting', [{ question: '', answer: 'hello' }]]],
    [undefined],
    ['/agent hello'],
    ['@morgan Hello or hi?', '@morgan Which file?'],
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
  await run(scanIssuesAndRunningRuns(graph));
  const runs = await run(Effect.flatMap(Store, s => s.listRecords()));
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
    waiting: { on: 'review', why: 'token abc' },
  };
  writeIssueAt(issuePath(where.tracker, 8), '---\ntitle: Review\nstate: open\nauthor: morgan\nlabels: []\n---\n');
  const first = services(where, []);
  await first.run(Effect.flatMap(Store, s => Effect.andThen(s.put(oldest), s.put(checking))));
  await first.run(Effect.andThen(writeStatus(flow, newer, graph), writeStatus(flow, held, graph)));
  const published = [7, 8].flatMap(
    n => JSON.parse(readFileSync(issuePath(where.tracker, n, 'runs.json'), 'utf8')) as Run[]
  );

  rmSync(where.data, { recursive: true });
  mkdirSync(where.data);
  const { specs, run } = services(where, []);
  await run(scanIssuesAndRunningRuns(graph));
  const runs = await run(Effect.flatMap(Store, s => s.listRecords()));
  expect([
    published.map(r => [r.id, r.waiting]).toSorted(),
    runs.map(r => [r.id, r.status, r.ended]).toSorted(),
    specs.length,
  ]).toEqual([
    [
      [checking.id, undefined],
      [newer.id, undefined],
      [held.id, { on: 'review', why: '' }],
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
  await Effect.runPromise(appendInboxEvents(where.data, [ready]));
  const { specs, run } = services(where, []);
  await takeIntake(where, run, graph);
  await run(scanInbox(graph, where.data, undefined, new Map()));
  await run(scanIssuesAndRunningRuns(graph));
  const runs = await run(Effect.flatMap(Store, s => s.listRecords()));
  expect([runs, specs.length]).toEqual([[], 0]);
});
