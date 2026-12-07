import { makeCliCall } from './fixtures.ts';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { Effect, Stream } from 'effect';
import { expect, it } from 'vitest';
import { Store, fileStore, startRun } from '../src/store.ts';
import { queueVerbCall } from '../src/run/start.ts';
import { readCallOutcome, readIssueWithPull, readQueuedOutcome, writeReceivedEvents } from '../src/run/events.ts';

import type { Event } from '../src/plugins/events.ts';
import { sumHumanInteractions } from '../src/plugins/interactions.ts';
import { type Run, type Trace } from '../src/record.ts';
import { tmp } from './kit.ts';
import { fresh, graph, makeTestEvent, w, world } from './world.ts';

const said = (id: string, body: string, at: string, source?: 'cli') =>
  makeTestEvent({
    id,
    issue: 7,
    kind: 'comment',
    actor: 'morgan',
    trusted: true,
    at,
    comment: { id, author: 'morgan', body, at },
    ...(source && { source }),
  });

it('records each revision of what a run hears once, after the line that says since when', async () => {
  const run = fresh();
  const first = said('c1', 'hi', '2026-10-16T00:00:02.000Z');
  const lines = await Effect.runPromise(
    Effect.gen(function* () {
      yield* startRun(run);
      yield* writeReceivedEvents(run, [first, first, said('cli-1', 'go', first.at, 'cli')], run.started);
      yield* writeReceivedEvents(run, [first, { ...first, comment: { ...first.comment!, body: 'hi again' } }]);
      return yield* Stream.runCollect((yield* Store).read(run.id));
    }).pipe(Effect.provide(fileStore(tmp('heard'))))
  );
  const kept = lines.flatMap(t =>
    'inputs' in t ? [['inputs', t.inputs.since]] : 'event' in t ? [['event', t.event.comment?.body]] : []
  );
  expect(kept).toEqual([
    ['inputs', run.started],
    ['event', 'hi'],
    ['event', 'hi again'],
  ]);
});

it('marks a run it starts recording late as covered from then on', async () => {
  const run = fresh();
  const lines = await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.put(run);
      yield* writeReceivedEvents(run, []);
      return yield* Stream.runCollect(store.read(run.id));
    }).pipe(Effect.provide(fileStore(tmp('heard-late'))))
  );
  const since = lines.flatMap(t => ('inputs' in t ? [t.inputs.since] : []));
  expect(since).toHaveLength(1);
  expect(since[0]! > run.started).toBe(true);
});

it('adds back only CLI lines to the timeline a run reads, so recorded tracker events appear once', async () => {
  const where = world();
  const run = fresh();
  const t = await Effect.runPromise(
    Effect.gen(function* () {
      yield* startRun(run);
      const before = yield* readIssueWithPull({ workflows: { [run.workflow]: w } }, run);
      yield* writeReceivedEvents(run, before.issue.events);
      yield* (yield* Store).trace(run.id, {
        at: run.started,
        step: run.step,
        call: { ...makeCliCall('answer', { issue: 7, input: { text: 'go' } }), id: 'cli-1', at: run.started },
      });
      return yield* readIssueWithPull({ workflows: { [run.workflow]: w } }, run);
    }).pipe(Effect.provide([fileStore(where.data), makeFolderLayer(where.tracker)]))
  );
  expect(t.issue.events.map(m => [m.source ?? 'tracker', m.comment?.body])).toEqual([
    ['tracker', '/agent'],
    ['cli', 'go'],
  ]);
});

it('gives admission hooks and the recorded events the timeline with the typed start and typed calls', async () => {
  const where = world();
  const run = fresh();
  const opened = '2026-10-16T00:00:00.000Z';
  const source = { origin: 'comments', actor: 'morgan', trusted: true };
  const start = {
    id: 'c-start',
    verb: 'start',
    workflow: 'issue',
    issue: 7,
    at: opened,
    input: { comment: opened },
    source,
  };
  const cli = { ...makeCliCall('answer', { issue: 7, input: { text: 'go' } }), id: 'cli-1', at: run.started };
  const { t, trace } = await Effect.runPromise(
    Effect.gen(function* () {
      yield* startRun(run);
      const store = yield* Store;
      yield* store.trace(run.id, ...[start, cli].map(call => ({ at: call.at, step: run.step, call })));
      const { t } = yield* readQueuedOutcome(graph, w, run, true);
      return { t, trace: yield* Stream.runCollect(store.read(run.id)) };
    }).pipe(Effect.provide([fileStore(where.data), makeFolderLayer(where.tracker)]))
  );
  expect(t!.issue.events.map(m => [m.source ?? 'tracker', m.comment?.body, m.call?.verb])).toEqual([
    ['tracker', '/agent', 'start'],
    ['cli', 'go', 'answer'],
  ]);
  expect(trace.flatMap(l => ('event' in l ? [[l.event.comment?.body, l.event.call?.verb]] : []))).toEqual([
    ['/agent', 'start'],
  ]);
});

const line = (at: string, more: object): Trace => ({ at, step: 'implement', ...more }) as Trace;
const at = (minute: number) => `2026-10-16T01:${String(minute).padStart(2, '0')}:00.000Z`;
const received = (minute: number, more: Partial<Event> = {}) =>
  line(at(minute), { event: { ...said(`c${minute}`, 'hi', at(minute)), ...more } });
const saved = (minute: number, state: Partial<Run>, cleared?: (keyof Run)[]) =>
  line(at(minute), { saved: state, ...(cleared && { cleared }) });

it.each([
  ['complete', [line(at(0), { inputs: { since: at(0) } })]],
  ['partial', [line(at(5), { inputs: { since: at(5) } })]],
  ['missing', []],
])('reads a run that marks its inputs as %s', (coverage, trace) => {
  expect(sumHumanInteractions([{ run: { started: at(0) }, trace }], at(30)).coverage).toBe(coverage);
});

it('counts each human action once across runs, inside each run, and only waits for people', () => {
  const first = {
    run: { started: at(0), ended: at(30) },
    trace: [
      line(at(0), { inputs: { since: at(0) } }),
      received(0),
      received(1, { kind: 'approved' }),
      received(2, { review: true }),
      received(3, { kind: 'label', label: 'ready' }),
      received(4, { kind: 'review_requested', reviewer: 'bob' }),
      received(5, { bot: true }),
      received(31),
      saved(6, { status: 'waiting', reason: 'Done?' }),
      saved(10, { status: 'running' }, ['reason']),
      saved(11, { status: 'waiting', waiting: { on: 'engine' } }),
      saved(12, { status: 'waiting', waiting: { on: 'run', id: 'child' } }),
      saved(13, { status: 'waiting', waiting: { why: 'plugin refusal' } }),
      saved(15, { status: 'waiting' }, ['waiting']),
    ],
  };
  const second = {
    run: { started: at(0) },
    trace: [line(at(0), { inputs: { since: at(0) } }), received(0), saved(20, { status: 'waiting', reason: 'Ship?' })],
  };
  expect(sumHumanInteractions([first, second], at(40))).toEqual({
    coverage: 'complete',
    comments: 1,
    reviews: 2,
    labels: 1,
    requests: 1,
    waitSeconds: (4 + 15 + 20) * 60,
    openWaitSeconds: 20 * 60,
  });
});

it('lets a run on a conflict workflow take a stop call and still ignore comments', async () => {
  const run = fresh();
  const quiet = { ...w, on: { ...w.on, conflict: {} } };
  const later = new Date(Date.parse(run.started) + 1000).toISOString();
  const heard = await Effect.runPromise(
    Effect.gen(function* () {
      yield* startRun(run);
      yield* queueVerbCall(run, makeCliCall('stop', { run: run.id, issue: 7, at: later, input: { why: 'enough' } }));
      return yield* readCallOutcome(quiet, run);
    }).pipe(Effect.provide([fileStore(tmp('quiet-call')), makeFolderLayer(tmp('quiet-call-tracker'))]))
  );
  expect(heard?.outcome).toEqual({ kind: 'stop', why: 'enough' });
});
