import { Effect, Exit, Stream } from 'effect';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { Trace } from '../src/record.ts';
import { engine } from '../src/requests.ts';
import { spendMeasures, type PolicyWatch } from '../src/result.ts';
import { Store } from '../src/store.ts';
import { Session } from '../src/session.ts';
import { runSession } from '../src/run/execute.ts';
import { runAdmission } from '../src/run/settle.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { callAs } from './kit.ts';
import { reply, start } from './fixtures.ts';
import { driveStored, fresh, graph, readTrace, services, w, world } from './world.ts';

let sequence = 0;
const setup = async () => {
  const where = world();
  const hosted = makeWatchHost();
  const instance = `policy-${sequence++}`;
  const context = services(where, [[start('one'), reply({ kind: 'ask', question: 'Which greeting?' })]]);
  await hosted.serve({
    name: instance,
    repo: graph.repo,
    every: 5,
    tracker: 'folder',
    data: where.data,
    graph,
    drive: () => Promise.resolve([]),
  });
  onTestFinished(() => hosted.stop());
  await context.run(Effect.flatMap(Store, store => store.put(fresh())));
  const call = callAs('budget');
  const set = (key: string, value: number, comparison: typeof PolicyWatch.Type.when.comparison = 'atLeast') =>
    call(engine.setWatch, {
      id: 'run-7',
      instance,
      key,
      when: { measure: spendMeasures.usd, comparison, value },
      action: { command: 'session.wait', why: key },
    });
  const usage = (usd: number) =>
    context.run(
      Effect.flatMap(Store, store =>
        store.trace('run-7', {
          at: new Date().toISOString(),
          step: 'triage',
          sessionEvent: { type: 'usage', input: 0, output: 0, usd },
        })
      )
    );
  return { ...context, where, instance, call, set, usage };
};

describe('registered policy watches', () => {
  it.each([
    ['above', 1, false],
    ['above', 0.9, true],
    ['atLeast', 1, true],
    ['atLeast', 1.1, false],
    ['below', 1, false],
    ['below', 1.1, true],
    ['atMost', 1, true],
    ['atMost', 0.9, false],
    ['equal', 1, true],
    ['equal', 1.1, false],
    ['notEqual', 1, false],
    ['notEqual', 1.1, true],
  ] as const)('compares measured values with %s %s', async (comparison, threshold, blocked) => {
    const test = await setup();
    await test.usage(1);
    await test.set('cap', threshold, comparison);
    const admitted = await test.run(runAdmission(graph, fresh()));
    expect(admitted.why).toBe(blocked ? 'cap' : undefined);
  });

  it('blocks before opening at equality and keeps progress until its own cap is raised', async () => {
    const test = await setup();
    await test.usage(1);
    const initial = {
      ...fresh(),
      tries: 2,
      rounds: { triage: 1 },
      feedback: 'Keep this feedback',
      retried: true as const,
    };
    await test.set('cap', 1);
    const waiting = await test.run(driveStored(w, initial, graph));
    expect(test.specs).toHaveLength(0);
    expect(waiting).toMatchObject({
      status: 'waiting',
      waiting: { why: 'cap' },
      step: initial.step,
      tries: 2,
      rounds: initial.rounds,
      feedback: initial.feedback,
      retried: true,
    });
    const old = await test.set('cap', 1);
    const next = await test.set('cap', 2);
    expect(next.revision).not.toBe(old.revision);
    expect(
      await test.call(engine.removeWatch, {
        id: initial.id,
        instance: test.instance,
        key: 'cap',
        revision: old.revision,
      })
    ).toEqual({ removed: false });
    const resumed = await test.run(runAdmission(graph, waiting));
    expect(resumed.run).toMatchObject({ status: 'running', tries: 2, feedback: initial.feedback, retried: true });
  });

  it('saves a live crossing as a policy wait without consuming a retry', async () => {
    const test = await setup();
    await test.set('cap', 1);
    const session = Session.of({
      open: () =>
        Stream.fromIterable([start('live'), { type: 'usage' as const, input: 0, output: 0, usd: 1 }]).pipe(
          Stream.concat(Stream.never)
        ),
    });
    const initial = { ...fresh(), tries: 2, feedback: 'Continue the same work' };
    const waiting = await test.run(driveStored(w, initial, graph).pipe(Effect.provideService(Session, session)));
    expect(waiting).toMatchObject({
      status: 'waiting',
      waiting: { why: 'cap' },
      step: initial.step,
      tries: 2,
      feedback: initial.feedback,
    });
    expect(waiting.retried).toBeUndefined();
  });

  it('blocks an aside before opening without changing its human wait', async () => {
    const test = await setup();
    await test.set('cap', 0);
    const human = {
      ...fresh(),
      status: 'waiting' as const,
      waiting: { on: 'engine' as const },
      reason: 'Answer first',
    };
    await test.run(Effect.flatMap(Store, store => store.put(human)));
    const spec = {
      harness: 'opencode',
      system: '',
      prompt: '',
      dir: test.where.root,
      tools: [],
      agent: 'implementor',
      minutes: 1,
    };
    const outcome = await test.run(runSession(graph, 'run-7', 'triage', spec, { aside: {} }).pipe(Effect.exit));
    expect(Exit.isFailure(outcome)).toBe(true);
    expect(test.specs).toHaveLength(0);
    expect(await test.run(Effect.flatMap(Store, store => store.get('run-7')))).toMatchObject(human);
  });

  it('keeps independent owners, keys and human waits intact', async () => {
    const test = await setup();
    const first = await test.set('cap', 0);
    const other = callAs('other');
    const second = await other(engine.setWatch, {
      id: 'run-7',
      instance: test.instance,
      key: 'cap',
      when: { measure: spendMeasures.usd, comparison: 'atLeast', value: 0 },
      action: { command: 'session.wait', why: 'other cap' },
    });
    expect(
      await other(engine.removeWatch, { id: 'run-7', instance: test.instance, key: 'cap', revision: first.revision })
    ).toEqual({ removed: false });
    await test.set('cap', 10);
    const held = await test.run(runAdmission(graph, fresh()));
    expect(held.why).toBe('other cap');
    await other(engine.removeWatch, { id: 'run-7', instance: test.instance, key: 'cap', revision: second.revision });
    const human = { ...held.run, waiting: { on: 'engine' as const }, reason: 'Answer first' };
    expect((await test.run(runAdmission(graph, human))).run).toMatchObject({
      status: 'waiting',
      waiting: human.waiting,
      reason: human.reason,
    });
  });

  it('retains identical revisions and reads the saved gate through a fresh service context', async () => {
    const test = await setup();
    const first = await test.set('cap', 0);
    expect(await test.set('cap', 0)).toEqual(first);
    const restarted = services(test.where, []);
    expect((await restarted.run(runAdmission(graph, fresh()))).why).toBe('cap');
  });

  it('holds unknown last values and rejects nonfinite thresholds', async () => {
    const test = await setup();
    await test.call(engine.setWatch, {
      id: 'run-7',
      instance: test.instance,
      key: 'unknown',
      when: { measure: { op: 'last', of: ['missing'] }, comparison: 'atLeast', value: 0 },
      action: { command: 'session.wait', why: 'unknown' },
    });
    expect((await test.run(runAdmission(graph, fresh()))).why).toContain('measurement unavailable');
    await expect(test.set('bad', Infinity)).rejects.toThrow();
  });

  it('blocks buffered judge admission and stops on its unsaved usage', async () => {
    const test = await setup();
    const spec = {
      harness: 'opencode',
      system: '',
      prompt: '',
      dir: test.where.root,
      tools: [],
      agent: 'judge',
      minutes: 1,
    };
    await test.set('cap', 0);
    const lines: Trace[] = [];
    const blocked = await test.run(runSession(graph, { run: 'run-7', lines }, 'triage', spec).pipe(Effect.exit));
    expect(Exit.isFailure(blocked)).toBe(true);
    expect(test.specs).toHaveLength(0);
    await test.set('cap', 1);
    let closed = false;
    const session = Session.of({
      open: () =>
        Stream.fromIterable([start('judge'), { type: 'usage' as const, input: 0, output: 0, usd: 1 }]).pipe(
          Stream.concat(Stream.never),
          Stream.ensuring(
            Effect.sync(() => {
              closed = true;
            })
          )
        ),
    });
    const crossed = await test.run(
      runSession(graph, { run: 'run-7', lines }, 'triage', spec).pipe(
        Effect.provideService(Session, session),
        Effect.exit
      )
    );
    expect(Exit.isFailure(crossed)).toBe(true);
    expect(closed).toBe(true);
    expect(lines.filter(line => 'session' in line && line.session.ended === 'budget')).toHaveLength(2);
  });

  it('interrupts a quiet active session after replacement, without acting on the next session', async () => {
    const test = await setup();
    await test.set('cap', 2);
    let opened!: () => void;
    const opening = new Promise<void>(resolve => {
      opened = resolve;
    });
    let closed = 0;
    const session = Session.of({
      open: () =>
        Stream.fromEffect(Effect.sync(opened)).pipe(
          Stream.flatMap(() => Stream.never),
          Stream.ensuring(
            Effect.sync(() => {
              closed++;
            })
          )
        ),
    });
    const spec = {
      harness: 'opencode',
      system: '',
      prompt: '',
      dir: test.where.root,
      tools: [],
      agent: 'implementor',
      minutes: 1,
    };
    const active = test.run(
      runSession(graph, 'run-7', 'triage', spec).pipe(Effect.provideService(Session, session), Effect.exit)
    );
    await opening;
    const stale = await test.set('cap', 0);
    const stopped = await active;
    expect(Exit.isFailure(stopped)).toBe(true);
    expect(closed).toBe(1);
    await test.set('cap', 2);
    await test.call(engine.removeWatch, { id: 'run-7', instance: test.instance, key: 'cap', revision: stale.revision });
    const next = await test.run(runSession(graph, 'run-7', 'triage', spec));
    expect(next.ended).toBe('stop');
    expect(
      readTrace(test.where.data, 'run-7').filter(line => 'session' in line && line.session.ended === 'budget')
    ).toHaveLength(1);
  });
});
