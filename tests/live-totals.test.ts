import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { Effect } from 'effect';
import { readTotal } from '../src/run/totals.ts';
import { makeNextValue, spendMeasures } from '../src/result.ts';
import { readRunSpend, runSessionHooks } from '../src/run/events.ts';
import { runStatusHooks, runUnaskedStatusHooks } from '../src/run/live.ts';
import { fileStore, Store } from '../src/store.ts';
import type { Graph } from '../src/folder.ts';
import type { SessionEvent } from '../src/schemas.ts';
import { fakeDocker, addTestHook, reply, start, withLimits } from './fixtures.ts';
import { driveStored, fresh, graph, readTrace, services, w, world } from './world.ts';
import { readPlugins } from '../src/plugin.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { syncIssue } from '../src/run/sync.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import overrun from './fixtures/remote/overrun.ts';
import { callAs, issuePath, writeIssueAt, makeIssueSubject } from './kit.ts';
import { engine } from '../src/requests.ts';

const usage = (usd: number): SessionEvent => ({ type: 'usage', input: 1000, output: 10, usd });
const tool = (id: string): SessionEvent => ({ type: 'tool', id, name: 'bash', input: {}, ok: true, output: '' });

describe('measures', () => {
  it('sums, counts, keeps max, min and last, and filters by where', () => {
    const measures = {
      usd: { op: 'sum', of: ['sessionEvent.usd', 'usd'] },
      tools: { op: 'count', where: { 'sessionEvent.type': 'tool' } },
      first: { op: 'min', of: ['at'] },
      latest: { op: 'max', of: ['at'] },
      model: { op: 'last', of: ['sessionEvent.model'] },
    } as const;
    const lines = [
      { at: '2026-11-27T10:00:09Z', sessionEvent: { type: 'usage', usd: 0.25, model: 'a' } },
      { at: '2026-11-27T10:00:10Z', sessionEvent: { type: 'tool' } },
      { at: '2026-11-27T10:00:02Z', usd: 1 },
      { at: '2026-11-27T10:00:11Z', sessionEvent: { type: 'usage', usd: 0.5, model: 'b' } },
    ];
    expect(lines.reduce((v, line) => makeNextValue(v, line, measures), {})).toEqual({
      usd: 1.75,
      tools: 1,
      first: '2026-11-27T10:00:02Z',
      latest: '2026-11-27T10:00:11Z',
      model: 'b',
    });
  });

  it('sums the input and output tokens of usage events into the run spend', () => {
    const lines = [
      { sessionEvent: { type: 'usage', input: 900, output: 40, cacheRead: 800, usd: 0.25 } },
      { sessionEvent: tool('a') },
      { sessionEvent: { ...tool('b'), output: 'done' } },
      { sessionEvent: { ...tool('c'), input: 10_000, output: 7 } },
      { usd: 1 },
      { sessionEvent: { type: 'usage', input: 100, output: 2 } },
    ];
    expect(lines.reduce((v, line) => makeNextValue(v, line, spendMeasures), {})).toEqual({
      usd: 1.25,
      input: 1000,
      output: 42,
    });
  });
});

describe('stored totals', () => {
  const dir = () => {
    const runDir = join(world().data, 'run-1');
    mkdirSync(runDir, { recursive: true });
    return runDir;
  };
  const line = (usd: number) =>
    `${JSON.stringify({ at: '2026-11-27T10:00:00Z', step: 's', sessionEvent: usage(usd) })}\n`;
  const read = (runDir: string) => Effect.runPromise(readTotal(runDir, spendMeasures));

  it('continues from the stored offset after a crash between append and total, counting each line once', async () => {
    const runDir = dir();
    const trace = join(runDir, 'trace.jsonl');
    writeFileSync(trace, line(1));
    expect((await read(runDir)).value).toEqual({ usd: 1, input: 1000, output: 10 });
    appendFileSync(trace, line(2));
    expect((await read(runDir)).value).toEqual({ usd: 3, input: 2000, output: 20 });
    expect((await read(runDir)).value).toEqual({ usd: 3, input: 2000, output: 20 });
  });

  it('never rereads lines before the offset and waits for a torn line to end', async () => {
    const runDir = dir();
    const trace = join(runDir, 'trace.jsonl');
    writeFileSync(trace, line(1));
    const first = await read(runDir);
    const path = join(runDir, 'totals', readdirSync(join(runDir, 'totals'))[0]!);
    writeFileSync(path, JSON.stringify({ ...first, value: { usd: 40 } }));
    const torn = line(2);
    appendFileSync(trace, torn.slice(0, 20));
    expect((await read(runDir)).value).toEqual({ usd: 40 });
    appendFileSync(trace, torn.slice(20));
    expect((await read(runDir)).value).toEqual({ usd: 42, input: 1000, output: 10 });
  });

  it('refolds the whole trace when the trace was rewritten under the offset', async () => {
    const runDir = dir();
    const trace = join(runDir, 'trace.jsonl');
    writeFileSync(trace, line(1) + line(2));
    await read(runDir);
    writeFileSync(trace, line(4));
    expect((await read(runDir)).value).toEqual({ usd: 4, input: 1000, output: 10 });
    writeFileSync(trace, line(10) + line(20) + line(30));
    expect((await read(runDir)).value).toEqual({ usd: 60, input: 3000, output: 30 });
  });

  it('refolds the whole trace when the stored total is unreadable', async () => {
    const runDir = dir();
    const trace = join(runDir, 'trace.jsonl');
    writeFileSync(trace, line(1) + line(2));
    await read(runDir);
    const path = join(runDir, 'totals', readdirSync(join(runDir, 'totals'))[0]!);
    writeFileSync(path, '{"read":');
    expect((await read(runDir)).value).toEqual({ usd: 3, input: 2000, output: 20 });
  });
});

const capped = withLimits(graph, { 'usd-per-run': 0.4 }, { 'usd-per-run': 5 });

describe('a session over its live limit', { timeout: 60_000 }, () => {
  beforeAll(() => fakeDocker().restore);
  const long = [
    start('t1'),
    usage(0.3),
    tool('a'),
    usage(0.3),
    tool('b'),
    usage(0.3),
    reply({ kind: 'comment', body: 'Brief' }),
  ];

  it('parks the run mid-session and writes nothing after the crossing line', async () => {
    const where = world();
    const { specs, run } = services(where, [long]);
    const waited = await run(driveStored(w, fresh(), capped));
    expect(waited).toMatchObject({ status: 'waiting', step: 'triage', waiting: { on: 'limits' } });
    const trace = readTrace(where.data, 'run-7');
    const events = trace.flatMap(t => ('sessionEvent' in t ? [t.sessionEvent.type] : []));
    expect(events).toEqual(['start', 'usage', 'tool', 'usage']);
    expect(trace.flatMap(t => ('session' in t ? [[t.session.ended, t.session.usd]] : []))).toEqual([['budget', 0.6]]);
    expect(await run(readRunSpend('run-7'))).toEqual({ usd: 0.6, input: 2000, output: 20 });
    expect(specs).toHaveLength(1);
  });

  const counting = (verb: 'stop' | 'wait' | undefined) => {
    const calls: number[] = [];
    const hook = {
      name: 'cap',
      on: {
        session: ({ spend }: { spend: { usd: number } }) => {
          calls.push(spend.usd);
          return spend.usd > 0.5 && verb
            ? { call: { verb, input: { why: `spent ${spend.usd}` }, reason: 'budget' as const } }
            : { watch: { measures: spendMeasures, pass: { properties: { usd: { maximum: 0.5 } } } } };
        },
      },
    };
    const hooked = addTestHook(graph, hook, h => h.plugin !== 'limits');
    return { calls, hooked };
  };

  it('calls the plugin only when the condition flips, and applies the verb it returns', async () => {
    const where = world();
    const { calls, hooked } = counting('stop');
    const { run } = services(where, [long]);
    const stopped = await run(driveStored(w, fresh(), hooked));
    expect(stopped).toMatchObject({ status: 'stopped', reason: 'spent 0.6' });
    expect(calls).toEqual([0, 0, 0.6, 0.6]);
  });

  it('lets the session go on when the plugin answers the crossing with nothing', async () => {
    const where = world();
    const { calls, hooked } = counting(undefined);
    const { run } = services(where, [long, [start('i1'), reply({ kind: 'ask', question: 'Done?' })]]);
    await run(driveStored(w, fresh(), hooked));
    const events = readTrace(where.data, 'run-7').flatMap(t => ('sessionEvent' in t ? [t.sessionEvent.type] : []));
    expect(events.filter(e => e === 'usage')).toHaveLength(3);
    expect(calls.slice(0, 3)).toEqual([0, 0, 0.6]);
  });

  it('folds the lines a plugin writes into its own watch and asks it again when they cross', async () => {
    const where = world();
    let written = 0;
    const watch = {
      measures: { notes: { op: 'count', where: { plugin: 'noter', 'data.kind': 'note' } } },
      pass: { properties: { notes: { maximum: 2 } } },
    } as const;
    const noter = {
      name: 'noter',
      on: {
        session: async ({ run }: { run: { id: string } }) => {
          if (written === 3)
            return { call: { verb: 'stop', input: { why: 'three notes' }, reason: 'budget' as const } };
          written++;
          await callAs('noter')(engine.writeTrace, { id: run.id, data: { kind: 'note' } });
          return { watch };
        },
      },
    };
    const hooked = addTestHook(counting(undefined).hooked, noter);
    const { run } = services(where, [long]);
    const watching = makeWatchHost();
    await watching.serve({
      name: 'a',
      repo: graph.repo,
      every: 5,
      data: where.data,
      graph: hooked,
      tracker: 'folder',
      drive: async () => [],
    });
    const stopped = await run(driveStored(w, fresh(), hooked));
    await watching.stop();
    const trace = readTrace(where.data, 'run-7');
    expect([
      stopped.status,
      stopped.reason,
      trace.filter(t => 'plugin' in t && t.plugin === 'noter').length,
      trace.flatMap(t => ('sessionEvent' in t ? [t.sessionEvent.type] : [])),
      trace.flatMap(t => ('session' in t ? [t.session.ended] : [])),
    ]).toEqual(['stopped', 'three notes', 3, ['start', 'usage', 'tool', 'usage', 'tool'], ['budget']]);
  });

  it('starts a workflow when a plugin answers the crossing with startRun', async () => {
    const where = world();
    const registry = await readPlugins([overrun]);
    const followup = { ...w, name: 'followup', on: { overrun: { issue: 8 } } };
    writeIssueAt(
      issuePath(where.tracker, 8),
      '---\ntitle: Spend report\nstate: open\nauthor: morgan\nlabels: []\n---\n'
    );
    const hooked: Graph = {
      ...graph,
      workflows: { ...graph.workflows, followup },
      registry: {
        ...graph.registry,
        triggers: { ...graph.registry.triggers, ...registry.triggers },
        hooks: registry.hooks,
        contexts: { ...graph.registry.contexts, ...registry.contexts },
      },
    };
    const { run } = services(where, [long, [start('f1'), reply({ kind: 'ask', question: 'Done?' })]]);
    const watching = makeWatchHost();
    await watching.serve({
      name: 'a',
      repo: graph.repo,
      every: 5,
      data: where.data,
      graph: hooked,
      tracker: 'folder',
      instancesChanged: { overrun: more => registry.instancesChanged.overrun!({ data: where.data, env: {}, ...more }) },
      drive: instruction => run(runInstruction(hooked, instruction, undefined, true)),
    });
    await run(driveStored(w, fresh(), hooked));
    const runs = await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(8) })));
    await watching.stop();
    expect(runs.map(r => [r.workflow, r.parent])).toEqual([['followup', 'overrun']]);
  });

  it('keeps counting after a restart from the stored total', async () => {
    const where = world();
    const { run } = services(where, [long]);
    await run(driveStored(w, fresh(), capped));
    const totals = join(where.data, 'run-7', 'totals');
    const name = readdirSync(totals).find(f => readFileSync(join(totals, f), 'utf8').includes('"usd"'))!;
    const saved = JSON.parse(readFileSync(join(totals, name), 'utf8'));
    expect(saved).toMatchObject({ scope: { run: 'run-7' }, value: { usd: 0.6, input: 2000, output: 20 } });
    const size = () => readFileSync(join(where.data, 'run-7', 'trace.jsonl')).length;
    expect(saved.read.trace).toBeLessThan(size());
    appendFileSync(
      join(where.data, 'run-7', 'trace.jsonl'),
      `${JSON.stringify({ at: '2026-11-27T10:00:00Z', step: 'triage', sessionEvent: usage(0.1) })}\n`
    );
    const restarted = Effect.provide(readRunSpend('run-7'), fileStore(where.data));
    expect(await Effect.runPromise(restarted)).toEqual({ usd: 0.7, input: 3000, output: 30 });
    expect(JSON.parse(readFileSync(join(totals, name), 'utf8')).read.trace).toBe(size());
  });
});

describe('run changes', () => {
  const recording = (watch?: object) => {
    const calls: { step: string; status: string; from?: { status: string; step: string } }[] = [];
    const hook = {
      name: 'recorder',
      on: {
        status: ({ run, from }: { run: { step: string; status: string }; from?: { status: string; step: string } }) => {
          calls.push({ step: run.step, status: run.status, ...(from && { from }) });
          return watch && { watch };
        },
      },
    };
    return { calls, hooked: addTestHook(graph, hook) };
  };

  it('calls the status hook once when a plugin measure flips on a trace append', async () => {
    const where = world();
    const { calls, hooked } = recording({
      measures: { usage: { op: 'count', where: { 'sessionEvent.type': 'usage' } } },
      pass: { properties: { usage: { maximum: 0 } } },
    });
    const { run } = services(where, []);
    const stored = fresh();
    await run(Effect.flatMap(Store, s => s.put(stored)));
    await run(runStatusHooks(hooked, stored));
    const at = new Date().toISOString();
    for (const usd of [0.1, 0.2, 0.3])
      await run(Effect.flatMap(Store, s => s.trace(stored.id, { at, step: stored.step, sessionEvent: usage(usd) })));
    expect(calls).toEqual([
      { step: stored.step, status: stored.status },
      { step: stored.step, status: stored.status, from: { step: stored.step, status: stored.status } },
    ]);
  });

  it('calls the status hook on a step entry before the first session of that step', async () => {
    const where = world();
    const { calls, hooked } = recording();
    const order: string[] = [];
    const { run } = services(
      where,
      [
        [start('t1'), reply({ kind: 'comment', body: 'Brief' })],
        [start('i1'), reply({ kind: 'ask', question: 'Which file?' })],
      ],
      () => order.push(`session ${order.filter(o => o.startsWith('session')).length + 1}`)
    );
    const seen = addTestHook(hooked, {
      name: 'order',
      on: { status: ({ run }: { run: { step: string } }) => void order.push(`status ${run.step}`) },
    });
    await run(driveStored(w, fresh(), seen));
    expect(calls.map(c => c.step)).toContain('implement');
    expect(order.indexOf('status implement')).toBeGreaterThan(order.indexOf('session 1'));
    expect(order.indexOf('status implement')).toBeLessThan(order.indexOf('session 2'));
  });

  it('asks the status hook on a sync about a live run it was never asked about, so its watch survives a restart', async () => {
    const where = world();
    const { calls, hooked } = recording({
      measures: { usage: { op: 'count', where: { 'sessionEvent.type': 'usage' } } },
      pass: { properties: { usage: { maximum: 0 } } },
    });
    const { run } = services(where, []);
    const stored = { ...fresh(), step: 'implement', status: 'waiting' as const, reason: 'Which file?' };
    await run(Effect.flatMap(Store, s => s.put(stored)));
    await run(syncIssue(hooked, { issue: 7 }));
    await run(syncIssue(hooked, { issue: 7 }));
    const at = new Date().toISOString();
    await run(Effect.flatMap(Store, s => s.trace(stored.id, { at, step: stored.step, sessionEvent: usage(0.1) })));
    const same = { step: 'implement', status: 'waiting' };
    expect(calls).toEqual([
      { ...same, from: same },
      { ...same, from: same },
    ]);
  });

  it('asks a status hook that failed again on the next sync', async () => {
    const where = world();
    let failing = true;
    const asked: boolean[] = [];
    const hooked = addTestHook(graph, {
      name: 'flaky',
      on: {
        status: () => {
          asked.push(failing);
          if (failing) throw new Error('tracker down');
        },
      },
    });
    const { run } = services(where, []);
    const stored = { ...fresh(), step: 'implement', status: 'waiting' as const, reason: 'Which file?' };
    await run(Effect.flatMap(Store, s => s.put(stored)));
    await run(runStatusHooks(hooked, stored));
    failing = false;
    await run(syncIssue(hooked, { issue: 7 }));
    await run(syncIssue(hooked, { issue: 7 }));
    expect(asked).toEqual([true, false]);
  });

  it('asks a status hook that failed on an ended run again on the next sync', async () => {
    const where = world();
    let failing = true;
    const asked: boolean[] = [];
    const hooked = addTestHook(graph, {
      name: 'flaky',
      on: {
        status: ({ run }: { run: { id: string } }) => {
          if (run.id !== 'run-7') return;
          asked.push(failing);
          if (failing) throw new Error('tracker down');
        },
      },
    });
    const { run } = services(where, []);
    const stored = { ...fresh(), step: 'merge', status: 'done' as const, ended: '2026-10-16T00:00:09.000Z' };
    await run(Effect.flatMap(Store, s => s.put(stored)));
    await run(runStatusHooks(hooked, stored));
    failing = false;
    await run(syncIssue(hooked, { issue: 7 }));
    await run(syncIssue(hooked, { issue: 7 }));
    expect(asked).toEqual([true, false]);
  });

  it('asks an unasked status hook with the stored run, not the listed one', async () => {
    const where = world();
    const { calls, hooked } = recording();
    const { run } = services(where, []);
    const stored = { ...fresh(), step: 'implement', status: 'waiting' as const, reason: 'Which file?' };
    await run(Effect.flatMap(Store, s => s.put(stored)));
    await run(runUnaskedStatusHooks(hooked, [{ ...stored, status: 'running' }]));
    const ended = { ...fresh(), id: 'run-8', status: 'done' as const, ended: '2026-10-16T00:00:09.000Z' };
    await run(Effect.flatMap(Store, s => s.put(ended)));
    await run(runUnaskedStatusHooks(hooked, [{ ...ended, status: 'running' }]));
    const same = { step: 'implement', status: 'waiting' };
    expect(calls).toEqual([{ ...same, from: same }]);
  });

  it('gives the session hooks the instance of the run', async () => {
    const where = world();
    const seen: unknown[] = [];
    const hooked = addTestHook(graph, {
      name: 'reader',
      on: { session: ({ run }: { run: unknown }) => void seen.push(run) },
    });
    const { run } = services(where, []);
    await run(
      Effect.andThen(
        Effect.flatMap(Store, s => s.put(fresh())),
        runSessionHooks(hooked, fresh(), {})
      )
    );
    expect(seen).toEqual([{ id: 'run-7', instance: basename(dirname(where.data)) }]);
  });

  it('saves the run before it calls the status hook', async () => {
    const where = world();
    const saved: string[] = [];
    const hooked = addTestHook(graph, {
      name: 'reader',
      on: {
        status: async ({ run }: { run: { id: string; step: string; status: string } }) => {
          const read = Effect.flatMap(Store, s => s.get(run.id));
          const stored = await Effect.runPromise(Effect.provide(read, fileStore(where.data)));
          saved.push(`${run.step} ${run.status}: ${stored?.step} ${stored?.status}`);
        },
      },
    });
    const { run } = services(where, [
      [start('t1'), reply({ kind: 'comment', body: 'Brief' })],
      [start('i1'), reply({ kind: 'ask', question: 'Which file?' })],
    ]);
    await run(driveStored(w, fresh(), hooked));
    expect(saved).toEqual(['implement running: implement running', 'implement waiting: implement waiting']);
  });

  it('calls the status hook only when the status or the step changes', async () => {
    const where = world();
    const { calls, hooked } = recording();
    const { run } = services(where, [
      [start('t1'), reply({ kind: 'comment', body: 'Brief' })],
      [start('i1'), reply({ kind: 'ask', question: 'Which file?' })],
    ]);
    await run(driveStored(w, fresh(), hooked));
    expect(calls).toEqual([
      { step: 'implement', status: 'running', from: { step: 'triage', status: 'running' } },
      { step: 'implement', status: 'waiting', from: { step: 'implement', status: 'running' } },
    ]);
  });
});
