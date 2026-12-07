import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Exit, Schema, Stream } from 'effect';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Trace } from '../src/record.ts';
import { Rpc } from 'effect/rpc';
import { definePlugin, makeHandler, makeWatchAction, readPlugins } from '../src/plugin.ts';
import { engine } from '../src/requests.ts';
import { PolicyMatch, spendMeasures, type PolicyWatch } from '../src/result.ts';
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
      action: { kind: 'command', command: 'session.wait', why: key },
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
      action: { kind: 'command', command: 'session.wait', why: 'other cap' },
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
      action: { kind: 'command', command: 'session.wait', why: 'unknown' },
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

const MatchedBudget = Rpc.make('budget.matched', {
  payload: { input: Schema.Struct({ cap: Schema.Finite }), match: PolicyMatch },
});
const observe = async () => {
  const test = await setup();
  const notices: (typeof MatchedBudget.payloadSchema.Type)[] = [];
  let failures = 0;
  const registry = await readPlugins([
    definePlugin({
      name: 'observer',
      handlers: makeHandler(MatchedBudget, async notice => {
        if (failures-- > 0) throw new Error('delivery interrupted');
        notices.push(notice);
      }),
    }),
  ]);
  const host = registry.openRequests('observer', { data: test.where.data, env: {} });
  const register = (debounce?: { waitMs: number; maxWaitMs: number }) =>
    host.call(engine.setWatch, {
      id: 'run-7',
      instance: test.instance,
      key: 'note',
      when: { measure: { op: 'last', of: ['data.spent'] }, comparison: 'atLeast', value: 1 },
      action: makeWatchAction(MatchedBudget, { cap: 1 }, debounce),
    });
  const sample = (spent: number) =>
    test.run(
      Effect.flatMap(Store, store =>
        store.trace('run-7', {
          at: new Date().toISOString(),
          step: 'triage',
          plugin: 'fixture',
          data: { spent },
        })
      )
    );
  return {
    ...test,
    notices,
    register,
    sample,
    host,
    fail: () => {
      failures = 1;
    },
  };
};

describe('registered policy notifications', () => {
  it('retains a crossing and clear written in one trace batch', async () => {
    const test = await observe();
    await test.register();
    await test.run(
      Effect.flatMap(Store, store =>
        store.trace(
          'run-7',
          { at: new Date().toISOString(), step: 'triage', plugin: 'fixture', data: { spent: 1 } },
          { at: new Date().toISOString(), step: 'triage', plugin: 'fixture', data: { spent: 0 } }
        )
      )
    );
    await vi.waitFor(() => expect(test.notices).toHaveLength(1));
    expect(test.notices[0]!.match).toMatchObject({
      first: { value: 1 },
      latest: { value: 0, matched: false },
      crossings: 1,
    });
  });

  it('replays a crossing and clear recorded while the observer is disconnected', async () => {
    const test = await observe();
    await test.register();
    const entries = [1, 0].map(spent => ({
      at: new Date().toISOString(),
      step: 'triage',
      plugin: 'fixture',
      data: { spent },
    }));
    appendFileSync(
      join(test.where.data, 'run-7', 'trace.jsonl'),
      entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'
    );
    await test.register();
    await vi.waitFor(() => expect(test.notices).toHaveLength(1));
    expect(test.notices[0]!.match).toMatchObject({
      first: { value: 1 },
      latest: { value: 0, matched: false },
      crossings: 1,
    });
  });

  it('delivers an initial match once, rearms, and leaves admission unblocked', async () => {
    const test = await observe();
    await test.sample(1);
    const first = await test.register();
    await vi.waitFor(() => expect(test.notices).toHaveLength(1));
    expect(await test.register()).toEqual(first);
    expect((await test.run(runAdmission(graph, fresh()))).why).toBeUndefined();
    await test.sample(2);
    expect(test.notices).toHaveLength(1);
    await test.sample(0);
    await test.sample(1);
    await vi.waitFor(() => expect(test.notices).toHaveLength(2));
    expect(test.notices[1]!.match.id).not.toBe(test.notices[0]!.match.id);
  });

  it('waits for quiet while retaining a short crossing and latest cleared value', async () => {
    const test = await observe();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await test.register({ waitMs: 100, maxWaitMs: 500 });
    await test.sample(1);
    await test.sample(0);
    expect(test.notices).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(99);
    expect(test.notices).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(test.notices).toHaveLength(1);
    expect(test.notices[0]!.match).toMatchObject({
      first: { value: 1 },
      latest: { value: 0, matched: false },
      crossings: 1,
    });
  });

  it('bounds continuous updates with maxWait and cancels replaced revisions', async () => {
    const test = await observe();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const first = await test.register({ waitMs: 120, maxWaitMs: 180 });
    await test.sample(1);
    const counts: number[] = [];
    for (let value = 2; value <= 4; value++) {
      await vi.advanceTimersByTimeAsync(50);
      await test.sample(value);
      counts.push(test.notices.length);
    }
    expect(counts).toEqual([0, 0, 0]);
    await vi.advanceTimersByTimeAsync(29);
    expect(test.notices).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(test.notices).toHaveLength(1);
    await test.sample(0);
    await test.sample(1);
    await test.host.call(engine.removeWatch, {
      id: 'run-7',
      instance: test.instance,
      key: 'note',
      revision: first.revision,
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(test.notices).toHaveLength(1);
  });

  it('reconnects a saved pending notice after an engine process restart', async () => {
    const test = await setup();
    const output = join(test.where.root, 'notice.json');
    const script = `
      import { writeFileSync } from 'node:fs';
      import { Schema } from 'effect';
      import { Rpc } from 'effect/rpc';
      import { definePlugin, makeHandler, makeWatchAction, readPlugins } from './src/plugin.ts';
      import { engine } from './src/requests.ts';
      import { PolicyMatch } from './src/result.ts';
      import { serving } from './src/run/served.ts';
      const [data, output, phase] = process.argv.slice(1);
      const request = Rpc.make('budget.matched', { payload: { input: Schema.Struct({ cap: Schema.Finite }), match: PolicyMatch } });
      const plugins = await readPlugins([definePlugin({ name: 'observer', handlers: makeHandler(request, async notice => {
        writeFileSync(output, JSON.stringify(notice));
        setTimeout(() => process.exit(0), 10);
      }) })]);
      serving.set('restart', { name: 'restart', data, graph: {}, tracker: 'folder', drive: async () => [] });
      const { call } = plugins.openRequests('observer', { data, env: {} });
      await call(engine.setWatch, { id: 'run-7', instance: 'restart', key: 'note',
        when: { measure: { op: 'last', of: ['data.spent'] }, comparison: 'atLeast', value: 1 },
        action: makeWatchAction(request, { cap: 1 }, { waitMs: 100, maxWaitMs: 500 }) });
      if (phase === 'accept') {
        await call(engine.writeTrace, { id: 'run-7', instance: 'restart', data: { spent: 1 } });
        process.exit(0);
      }
      if (phase === 'arm') process.exit(0);
      await new Promise(resolve => setTimeout(resolve, 2000));
      process.exit(2);
    `;
    const execute = (phase: string, data = test.where.data, destination = output) =>
      execFileSync(process.execPath, ['--input-type=module', '-e', script, data, destination, phase], {
        cwd: process.cwd(),
        env: { ...process.env, NODE_OPTIONS: '' },
        timeout: 10000,
      });
    execute('accept');
    const saved = JSON.parse(readFileSync(join(test.where.data, 'run-7', 'watches.json'), 'utf8'));
    execute('recover');
    expect(JSON.parse(readFileSync(output, 'utf8')).match.id).toBe(saved[0].notice.id);
    const offline = await setup();
    const offlineOutput = join(offline.where.root, 'offline-notice.json');
    execute('arm', offline.where.data, offlineOutput);
    const entries = [1, 0].map(spent => ({
      at: new Date().toISOString(),
      step: 'triage',
      plugin: 'fixture',
      data: { spent },
    }));
    appendFileSync(
      join(offline.where.data, 'run-7', 'trace.jsonl'),
      entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'
    );
    execute('recover', offline.where.data, offlineOutput);
    expect(JSON.parse(readFileSync(offlineOutput, 'utf8')).match).toMatchObject({
      first: { value: 1 },
      latest: { value: 0, matched: false },
      crossings: 1,
    });
  });

  it('retries the saved match identity after failure', async () => {
    const test = await observe();
    test.fail();
    await test.register();
    await test.sample(1);
    await vi.waitFor(() => expect(test.notices).toHaveLength(1), { timeout: 2500 });
    expect(test.notices[0]!.match.sequence).toBe(1);
  });

  it('refuses invalid debounce bounds', async () => {
    const test = await observe();
    await expect(test.register({ waitMs: 100, maxWaitMs: 50 })).rejects.toThrow('maxWaitMs');
  });

  it('refuses a debounce beyond the timer range', async () => {
    const test = await observe();
    await expect(test.register({ waitMs: 2147483648, maxWaitMs: 2147483648 })).rejects.toThrow();
  });
});
