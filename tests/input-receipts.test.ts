import { join } from 'node:path';
import { Effect, Fiber, Stream } from 'effect';
import { expect, it, onTestFinished } from 'vitest';
import { engine } from '../src/requests.ts';
import { Store } from '../src/store.ts';
import { startRecordRun } from '../src/run/start.ts';
import { runSteps } from '../src/run/steps.ts';
import { scanStoredRuns } from '../src/run/scan.ts';
import { queueVerbCall, waitForCall, writeDelivered, writeHandled } from '../src/run/events.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { callAs } from './kit.ts';
import { services, world } from './world.ts';
import { merging } from './tick-fixtures.ts';

const setup = async (wake?: () => void) => {
  const where = world();
  const { run } = services(where, []);
  const record = await run(startRecordRun(merging, { workflow: 'issue', step: 'merge' }, { startKey: 'receipt-run' }));
  if (!record) throw new Error('start was not accepted');
  let pokes = 0;
  let rejectWake = false;
  const watching = makeWatchHost();
  await watching.serve({
    name: 'receipts',
    repo: merging.repo,
    data: where.data,
    graph: merging,
    every: 5,
    drive: async () => [],
    poke: () => {
      if (rejectWake) throw new Error('after saved acceptance');
      pokes++;
      wake?.();
    },
  });
  onTestFinished(() => watching.stop());
  pokes = 0;
  const call = callAs('sender');
  const target = { id: record.id, instance: 'receipts' };
  const input = { ...target, text: 'Keep this input.', key: 'one' };
  return {
    where,
    run,
    record,
    call,
    target,
    input,
    pokes: () => pokes,
    rejectWake: (value: boolean) => {
      rejectWake = value;
    },
  };
};

it('wakes accepted and replayed durable input and leaves terminal queued policy to its caller', async () => {
  const test = await setup();
  let wakes = 0;
  const listen = () =>
    Effect.runFork(
      waitForCall(join(test.where.data, test.record.id)).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            wakes++;
          })
        )
      )
    );
  const first = listen();
  onTestFinished(() => Effect.runPromise(Fiber.interrupt(first)));
  await Effect.runPromise(Effect.yieldNow);
  const accepted = await test.call(engine.inputRun, test.input);
  await Effect.runPromise(Effect.yieldNow);
  expect(wakes).toBe(1);
  expect(await test.call(engine.readInput, { ...test.target, call: accepted.id })).toEqual({
    id: accepted.id,
    status: 'queued',
  });
  const retry = listen();
  onTestFinished(() => Effect.runPromise(Fiber.interrupt(retry)));
  await Effect.runPromise(Effect.yieldNow);
  expect(await test.call(engine.inputRun, test.input)).toEqual(accepted);
  await Effect.runPromise(Effect.yieldNow);
  expect(wakes).toBe(2);
  expect(test.pokes()).toBe(2);
  const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(test.record.id))));
  expect(lines.filter(line => 'call' in line && line.call.id === accepted.id)).toHaveLength(1);
  await test.run(Effect.flatMap(Store, store => store.put({ ...test.record, status: 'done' })));
  expect(await test.call(engine.readInput, { ...test.target, call: accepted.id })).toEqual({
    id: accepted.id,
    status: 'queued',
  });
});

it('observes delivered input from the saved answer before its handled receipt survives reconstruction', async () => {
  const test = await setup();
  const accepted = await test.call(engine.inputRun, test.input);
  await expect(
    test.run(
      runSteps(merging.workflows.issue, test.record, merging).pipe(
        Effect.updateService(Store, store => ({
          ...store,
          put: next =>
            Effect.andThen(
              store.put(next),
              next.answers?.some(answer => answer.call === accepted.id)
                ? Effect.die('after saved delivery')
                : Effect.void
            ),
        }))
      )
    )
  ).rejects.toThrow('after saved delivery');
  expect(await test.call(engine.readInput, { ...test.target, call: accepted.id })).toEqual({
    id: accepted.id,
    status: 'delivered',
  });
  const restarted = services(test.where, []);
  const saved = await restarted.run(Effect.flatMap(Store, store => store.getRecord(test.record.id)));
  await restarted.run(runSteps(merging.workflows.issue, saved!, merging));
  const after = await restarted.run(Effect.flatMap(Store, store => store.getRecord(test.record.id)));
  expect(after?.answers).toEqual([{ question: '', answer: test.input.text, call: accepted.id }]);
  expect(await test.call(engine.readInput, { ...test.target, call: accepted.id })).toEqual({
    id: accepted.id,
    status: 'delivered',
  });
  const lines = await restarted.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(test.record.id))));
  expect(lines.filter(line => 'handled' in line && line.handled.events.includes(accepted.id))).toHaveLength(1);
});

it('observes handled-only delivery and refusal without exposing foreign or non-input calls', async () => {
  const test = await setup();
  const accepted = await test.call(engine.inputRun, test.input);
  const delivered = await test.call(engine.inputRun, { ...test.input, key: 'handled-only' });
  await test.run(writeHandled(test.record, [{ id: delivered.id }]));
  expect((await test.run(Effect.flatMap(Store, store => store.getRecord(test.record.id))))?.answers).toBeUndefined();
  expect(await test.call(engine.readInput, { ...test.target, call: delivered.id })).toEqual({
    id: delivered.id,
    status: 'delivered',
  });
  const before = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(test.record.id))));
  await test.run(
    writeDelivered(
      test.record,
      before.flatMap(line => ('call' in line && line.call.id === accepted.id ? [line.call] : []))
    )
  );
  expect(await test.call(engine.readInput, { ...test.target, call: accepted.id })).toEqual({
    id: accepted.id,
    status: 'delivered',
  });
  await test.run(writeHandled(test.record, [{ id: accepted.id }], 'The receiver declined this input.'));
  expect(await test.call(engine.readInput, { ...test.target, call: accepted.id })).toEqual({
    id: accepted.id,
    status: 'refused',
    why: 'The receiver declined this input.',
  });
  await expect(callAs('another')(engine.readInput, { ...test.target, call: accepted.id })).rejects.toThrow('no input');
  await expect(test.call(engine.readInput, { ...test.target, call: 'unknown' })).rejects.toThrow('no input');
  await test.run(
    queueVerbCall(test.record, {
      id: 'other-command',
      at: new Date().toISOString(),
      run: test.record.id,
      verb: 'stop',
      input: { why: 'Stop' },
      source: { origin: 'sender', actor: 'sender', trusted: true },
    })
  );
  await expect(test.call(engine.readInput, { ...test.target, call: 'other-command' })).rejects.toThrow('no input');
});

it('recovers the same input after a scheduler failure between its durable save and acknowledgment', async () => {
  const test = await setup();
  test.rejectWake(true);
  await expect(test.call(engine.inputRun, test.input)).rejects.toThrow('after saved acceptance');
  test.rejectWake(false);
  const accepted = await test.call(engine.inputRun, test.input);
  expect(await test.call(engine.readInput, { ...test.target, call: accepted.id })).toEqual({
    id: accepted.id,
    status: 'queued',
  });
  const lines = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(test.record.id))));
  expect(lines.filter(line => 'call' in line && line.call.id === accepted.id)).toHaveLength(1);
});

it('retains a selected input delivery across reconstruction before any handled receipt', async () => {
  const test = await setup();
  const accepted = await test.call(engine.inputRun, test.input);
  const calls = await test.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(test.record.id))));
  const input = calls.flatMap(line => ('call' in line && line.call.id === accepted.id ? [line.call] : []));
  await test.run(writeDelivered(test.record, input));
  const restarted = services(test.where, []);
  await restarted.run(writeDelivered(test.record, input));
  expect(await test.call(engine.readInput, { ...test.target, call: accepted.id })).toEqual({
    id: accepted.id,
    status: 'delivered',
  });
  const lines = await restarted.run(Effect.flatMap(Store, store => Stream.runCollect(store.read(test.record.id))));
  expect(lines.filter(line => 'delivered' in line && line.delivered.events.includes(accepted.id))).toHaveLength(1);
  expect(lines.some(line => 'handled' in line && line.handled.events.includes(accepted.id))).toBe(false);
  expect(
    (await restarted.run(Effect.flatMap(Store, store => store.getRecord(test.record.id))))?.answers
  ).toBeUndefined();
});

it('drives source-free waiting input from its acceptance wake without another poll', async () => {
  let driven = Promise.resolve();
  let ready = false;
  const test = await setup(() => {
    if (ready) driven = driven.then(() => test.run(scanStoredRuns(merging))).then(() => undefined);
  });
  ready = true;
  const accepted = await test.call(engine.inputRun, test.input);
  await driven;
  expect(await test.call(engine.readInput, { ...test.target, call: accepted.id })).toEqual({
    id: accepted.id,
    status: 'delivered',
  });
  expect(await test.run(Effect.flatMap(Store, store => store.getRecord(test.record.id)))).toMatchObject({
    id: test.record.id,
    status: 'waiting',
    step: 'merge',
    answers: [{ question: '', answer: test.input.text, call: accepted.id }],
  });
  expect(await test.call(engine.inputRun, test.input)).toEqual(accepted);
  await driven;
  expect((await test.run(Effect.flatMap(Store, store => store.getRecord(test.record.id))))?.answers).toHaveLength(1);
});
