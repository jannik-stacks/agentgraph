import { rmSync } from 'node:fs';
import { Effect, Stream, Struct } from 'effect';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { RunRecord } from '../src/record.ts';
import { engine } from '../src/requests.ts';
import { fileStore, Store } from '../src/store.ts';
import { readCallOutcome, writeHandled } from '../src/run/events.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { callAs, tmp } from './kit.ts';
import { merging } from './tick-fixtures.ts';
import { fresh } from './world.ts';

const SUBJECTS = [
  { name: 'opaque subject', subject: { plugin: 'documents', id: 'chapter:alpha' } },
  { name: 'no subject', subject: undefined },
] as const;

describe('run-targeted input', () => {
  it.each(SUBJECTS)('queues and delivers with $name without a source service', async ({ subject }) => {
    const data = tmp('opaque-input');
    onTestFinished(() => rmSync(data, { recursive: true, force: true }));
    const run = <A, E>(effect: Effect.Effect<A, E, Store>) =>
      Effect.runPromise(Effect.provide(effect, fileStore(data)));
    const record: RunRecord = {
      ...Struct.omit(fresh(), ['subject']),
      id: 'opaque-input',
      step: 'merge',
      status: 'running',
      definition: merging.definition!,
      ...(subject && { subject }),
    };
    await run(Effect.flatMap(Store, store => store.put(record)));
    const host = makeWatchHost();
    await host.serve({
      name: 'opaque-input',
      data,
      graph: merging,
      repo: 'demo/workspace',
      every: 5,
      tracker: 'unused',
      drive: async () => {
        throw new Error('input must not invoke a source-bound drive');
      },
    });
    onTestFinished(() => host.stop());
    const call = callAs('sender');
    const input = { instance: 'opaque-input', id: record.id, key: 'first', text: 'Keep the section title.' };
    const receipt = await call(engine.inputRun, input);
    expect(await call(engine.inputRun, input)).toEqual(receipt);
    const trace = await run(Effect.flatMap(Store, store => Stream.runCollect(store.read(record.id))));
    const queued = trace.flatMap(line => ('call' in line ? [line.call] : []));
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ id: receipt.id, run: record.id, verb: 'input' });
    expect(queued[0]).not.toHaveProperty('issue');
    expect(await run(readCallOutcome(merging.workflows.issue, record))).toBeUndefined();
    await host.stop();

    const restored = await run(Effect.flatMap(Store, store => store.getRecord(record.id)));
    const waiting: RunRecord = { ...restored!, status: 'waiting' };
    await run(Effect.flatMap(Store, store => store.put(waiting)));
    const delivered = await run(readCallOutcome(merging.workflows.issue, waiting));
    expect(delivered).toMatchObject({ outcome: { kind: 'answer', text: input.text }, events: [{ id: receipt.id }] });
    await run(writeHandled(waiting, delivered!.events));
    expect(await run(readCallOutcome(merging.workflows.issue, waiting))).toBeUndefined();
    expect((await run(Effect.flatMap(Store, store => store.getRecord(record.id))))?.subject).toEqual(subject);
  });
});
