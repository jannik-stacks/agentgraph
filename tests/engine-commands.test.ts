import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createLock } from '../src/owner.ts';
import { join } from 'node:path';
import { Effect, Result, Schema, Semaphore, Stream } from 'effect';
import { Rpc } from 'effect/rpc';
import { describe, expect, it } from 'vitest';
import { definePlugin, readDataDir, readPlugins } from '../src/plugin.ts';
import { makeProcessArgs } from '../src/serve.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { syncIssue } from '../src/run/sync.ts';
import { queueVerbCall, readCallOutcome, writeHandled } from '../src/run/events.ts';
import { getGate, scanIssuesAndRunningRuns } from '../src/run/scan.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { engine } from '../src/requests.ts';
import { makeSubject, type Subject, type VerbCall } from '../src/event.ts';
import { findBranch } from '../src/plugins/pulls.ts';
import { Store } from '../src/store.ts';
import { makeOutcomeLine } from '../src/trace.ts';
import { begin } from '../src/workflow.ts';
import { isOnSubject, type Run } from '../src/record.ts';
import commander from './fixtures/remote/commander.ts';
import { merging, small, waiting } from './tick-fixtures.ts';
import { readTrace, say, services, world, driveStored } from './world.ts';
import { addTestHook, makeCliCall, reply, spySubjects, start } from './fixtures.ts';
import { callAs, git, issuePath, makeIssueSubject, writeIssueAt } from './kit.ts';

const dir = new URL('./fixtures/remote/', import.meta.url).pathname;
const data = Effect.runSync(readDataDir);
const asks = [start('i'), reply({ kind: 'ask', question: 'Which file?' })];
let calls = 0;
const makeRunCall = (verb: string, more: Partial<VerbCall> = {}): VerbCall => ({
  verb,
  id: `call-${++calls}`,
  at: new Date().toISOString(),
  run: 'run-7',
  input: {},
  source: { origin: 'cli', actor: 'keeper', trusted: true },
  ...more,
});
const makeArchivedGraph = (names: string[]) => {
  const wait = { name: 'merge', does: { wait: 'human' as const }, checks: [], tries: 1 };
  const made = names.map(name => [name, { ...merging.workflows.issue, name, on: { archived: {} }, steps: [wait] }]);
  return { ...merging, workflows: { ...merging.workflows, ...Object.fromEntries(made) } };
};
const putLiveRun = (graph: ReturnType<typeof makeArchivedGraph>, name: string) =>
  Effect.flatMap(Store, s =>
    s.put({
      ...begin(graph.workflows[name]!, {
        id: `${name}-live`,
        subject: makeIssueSubject(7),
        started: '2026-10-16T00:00:02.000Z',
      }),
      definition: graph.definition!,
    })
  );
const endRun = (id: string) =>
  Effect.flatMap(Store, s => Effect.flatMap(s.get(id), r => s.put({ ...r!, status: 'done', ended: r!.started })));

describe('engine commands', () => {
  it('delivers plugin-selected queued input through sync after reconstruction', async () => {
    const where = world();
    git(where.origin, 'update-ref', 'refs/heads/agentgraph/7', 'main');
    const first = services(where, []);
    await first.run(waiting(where));
    await first.run(
      Effect.flatMap(Store, s => Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, status: 'running' })))
    );
    const Send = Rpc.make('test.input', {
      payload: { text: Schema.String },
      success: engine.inputRun.successSchema,
      error: engine.inputRun.errorSchema,
    });
    const selector = definePlugin({
      name: 'selector',
      handles: [Send],
      hooks: {
        'test.input': ({ text }, { call }) => call(engine.inputRun, { id: 'run-7', key: 'chosen', text }),
      },
    });
    const registry = await readPlugins([selector]);
    const send = () =>
      registry.openRequests('selector', { data: where.data, env: {} }).call(Send, { text: 'Use blue.' });
    const watching = makeWatchHost();
    const serve = (run: typeof first.run) =>
      watching.serve({
        name: 'input',
        repo: 'acme/app',
        every: 5,
        data: where.data,
        graph: merging,
        tracker: 'folder',
        drive: instruction => run(runInstruction(merging, instruction, true)),
      });
    await serve(first.run);
    const accepted = await send();
    await watching.stop();
    const restarted = services(where, [
      [start('delivery'), reply({ kind: 'comment', body: 'Selected blue.' }, { kind: 'back', why: 'Use blue.' })],
      asks,
    ]);
    await restarted.run(
      Effect.flatMap(Store, s => Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, status: 'waiting' })))
    );
    const again = makeWatchHost();
    await again.serve({
      name: 'input',
      repo: 'acme/app',
      every: 5,
      data: where.data,
      graph: merging,
      tracker: 'folder',
      drive: instruction => restarted.run(runInstruction(merging, instruction, true)),
    });
    expect(await send()).toEqual(accepted);
    await restarted.run(syncIssue(merging, { issue: 7, marked: true }));
    const sessions = restarted.specs.length;
    expect(await send()).toEqual(accepted);
    await restarted.run(syncIssue(merging, { issue: 7, marked: true }));
    const trace = readTrace(where.data, 'run-7');
    expect(trace.filter(t => 'call' in t && t.call.id === accepted.id)).toHaveLength(1);
    expect(trace.filter(t => 'handled' in t && t.handled.events.includes(accepted.id))).toHaveLength(1);
    expect(restarted.specs.map(spec => spec.prompt).join('\n')).toContain('Use blue.');
    expect(restarted.specs).toHaveLength(sessions);
    await again.stop();
  });
  it('queues keyed input across restart until a human wait without interrupting an active step', async () => {
    const where = world();
    const first = services(where, []);
    await first.run(waiting(where));
    await first.run(
      Effect.flatMap(Store, s => Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, status: 'running' })))
    );
    const watching = makeWatchHost();
    await watching.serve({
      name: 'input',
      repo: 'acme/app',
      every: 5,
      data: where.data,
      graph: merging,
      tracker: 'folder',
      drive: instruction => first.run(runInstruction(merging, instruction, true)),
    });
    const call = callAs('sender');
    const input = { id: 'run-7', key: 'one', text: 'Keep this input.' };
    const accepted = await call(engine.inputRun, input);
    expect(await call(engine.inputRun, input)).toEqual(accepted);
    await expect(call(engine.inputRun, { ...input, text: 'Different.' })).rejects.toThrow('different text');
    await expect(call(engine.inputRun, { ...input, mode: 'steer' })).rejects.toThrow('steering is not supported');
    const active = await first.run(Effect.flatMap(Store, s => s.get('run-7')));
    expect(active).toMatchObject({ status: 'running', step: 'merge' });
    expect(await first.run(readCallOutcome(merging.workflows.issue, active!))).toBeUndefined();
    await first.run(Effect.flatMap(Store, s => s.put({ ...active!, status: 'stopped' })));
    await expect(call(engine.inputRun, { ...input, key: 'two' })).rejects.toThrow('cannot accept input');
    expect(await call(engine.inputRun, input)).toEqual(accepted);
    expect((await first.run(Effect.flatMap(Store, s => s.get('run-7'))))?.status).toBe('stopped');
    await watching.stop();
    const restarted = services(where, []);
    await restarted.run(Effect.flatMap(Store, s => s.put({ ...active!, status: 'waiting' })));
    const queued = await restarted.run(readCallOutcome(merging.workflows.issue, { ...active!, status: 'waiting' }));
    expect(queued).toMatchObject({
      outcome: { kind: 'answer', text: input.text },
      events: [{ id: accepted.id, verb: 'input' }],
    });
    await restarted.run(writeHandled(active!, queued!.events));
    expect(
      await restarted.run(readCallOutcome(merging.workflows.issue, { ...active!, status: 'waiting' }))
    ).toBeUndefined();
    expect(readTrace(where.data, 'run-7').filter(t => 'call' in t && t.call.id === accepted.id)).toHaveLength(1);
  });
  it.each([
    ['in process', () => readPlugins([commander])],
    ['served', () => readPlugins([], { './commander.ts': { container: true } }, { dir, launch: makeProcessArgs })],
  ])(
    'start, tell, read, list and stop a run from a watch %s',
    async (_, load) => {
      const where = world();
      const host = { data, env: {} };
      rmSync(join(data, 'plugins', 'commander'), { recursive: true, force: true });
      const registry = await load();
      const { run } = services(where, []);
      const watching = makeWatchHost();
      await watching.serve({
        name: 'a',
        repo: 'acme/app',
        every: 5,
        data: where.data,
        graph: small,
        tracker: 'folder',
        instancesChanged: { commander: more => registry.instancesChanged.commander!({ ...host, ...more }) },
        drive: instruction => run(runInstruction(small, instruction, true)),
      });
      await watching.stop();
      const path = join(host.data, 'plugins', 'commander', 'result.json');
      const result = JSON.parse(readFileSync(path, 'utf8'));
      const { id } = result.started;
      await run(syncIssue(small, { issue: 7, marked: true }));
      const stored = await run(Effect.flatMap(Store, s => s.get(id)));
      const calls = await run(
        Effect.flatMap(Store, s => Stream.runCollect(s.read(id))).pipe(
          Effect.map(lines => lines.flatMap(t => ('call' in t ? [[t.call.verb, t.call.source.actor]] : [])))
        )
      );
      expect([result, stored?.status, calls]).toEqual([
        {
          started: expect.objectContaining({ workflow: 'issue', parent: 'commander', status: 'running' }),
          read: id,
          listed: [id],
          told: id,
          missing: 'no run nope',
        },
        'stopped',
        [
          ['start', 'commander'],
          ['answer', 'commander'],
          ['stop', 'commander'],
        ],
      ]);
    },
    30_000
  );

  it.each([
    [{ move: 'pass' }, { kind: 'pass' }, 'merge done'],
    [{ move: 'back', why: 'add a test' }, { kind: 'back', why: 'add a test' }, 'implement waiting'],
  ] as const)('moves a run waiting at a human step: %j', async (move, outcome, after) => {
    const where = world();
    const { run } = services(where, [asks]);
    await run(waiting(where));
    const watching = makeWatchHost();
    await watching.serve({
      name: 'a',
      repo: 'acme/app',
      every: 5,
      data: where.data,
      graph: merging,
      tracker: 'folder',
      drive: instruction => run(runInstruction(merging, instruction, true)),
    });
    const moved = await callAs('mover')(engine.moveRun, { id: 'run-7', ...move }).then(r => r.status);
    await watching.stop();
    await run(syncIssue(merging, { issue: 7, marked: true }).pipe(Effect.ignore));
    const lines = await run(Effect.flatMap(Store, s => Stream.runCollect(s.read('run-7'))));
    const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
    expect([
      moved,
      lines.flatMap(t => ('outcome' in t ? [t.outcome] : [])).at(0),
      `${stored?.step} ${stored?.status}`,
    ]).toEqual(['waiting', outcome, after]);
  });

  it('tells a run waiting at a human step, sends it back when the aside proposes back, and reads its branch', async () => {
    const where = world();
    git(where.origin, 'update-ref', 'refs/heads/agentgraph/7', 'main');
    const { specs, run } = services(where, [
      [start('f'), reply({ kind: 'comment', body: 'Will undo.' }, { kind: 'back', why: 'undo the greeting' })],
      asks,
    ]);
    await run(waiting(where));
    const watching = makeWatchHost();
    await watching.serve({
      name: 'a',
      repo: 'acme/app',
      every: 5,
      data: where.data,
      graph: merging,
      tracker: 'folder',
      drive: instruction => run(runInstruction(merging, instruction, true)),
    });
    const call = callAs('asker');
    const told = await call(engine.tellRun, { id: 'run-7', text: 'please undo the greeting' });
    const listed = await call(engine.listRuns, { live: true });
    const seen = [told.branch, (await call(engine.readRun, { id: 'run-7' })).run.branch, listed.map(r => r.branch)];
    await watching.stop();
    await run(syncIssue(merging, { issue: 7, marked: true }).pipe(Effect.ignore));
    const calls = readTrace(where.data, 'run-7').flatMap(t => ('call' in t ? [[t.call.verb, t.call.input]] : []));
    expect([seen, specs[0]?.prompt, calls]).toEqual([
      ['agentgraph/7', 'agentgraph/7', ['agentgraph/7']],
      expect.stringContaining('on #7 or its pull request #8 while the run waits at merge:'),
      [['answer', { text: 'please undo the greeting' }]],
    ]);
    expect(readFileSync(issuePath(where.tracker, 7, 'events.jsonl'), 'utf8')).toContain('Will undo.');
  });

  it('stops the named run when two live runs of different workflows share the subject', async () => {
    const where = world();
    const { run } = services(where, []);
    const other = { ...merging.workflows.issue, name: 'other' };
    const both = { ...merging, workflows: { ...merging.workflows, other } };
    await run(waiting(where));
    await run(
      Effect.flatMap(Store, s =>
        Effect.flatMap(s.get('run-7'), r =>
          s.put({ ...r!, id: 'run-8', workflow: 'other', started: '2026-10-16T00:00:02.000Z' })
        )
      )
    );
    const watching = makeWatchHost();
    await watching.serve({
      name: 'a',
      repo: 'acme/app',
      every: 5,
      data: where.data,
      graph: both,
      tracker: 'folder',
      drive: instruction => run(runInstruction(both, instruction, true)),
    });
    await callAs('github')(engine.stopRun, { id: 'run-7', reply: 7, why: 'closed' });
    await watching.stop();
    await run(syncIssue(both, { issue: 7, marked: true }).pipe(Effect.ignore));
    const stored = await run(Effect.flatMap(Store, s => s.list()));
    expect(stored.map(r => [r.id, r.status]).toSorted()).toEqual([
      ['run-7', 'stopped'],
      ['run-8', 'waiting'],
    ]);
  });

  it('moves a run once per event key, and once for each distinct event at the same time', async () => {
    const where = world();
    const { run } = services(where, []);
    const flow = merging.workflows.issue;
    const review = {
      name: 'review',
      does: { wait: 'human' as const },
      checks: [],
      tries: 1,
      back: { to: 'implement' },
    };
    const twice = {
      ...merging,
      workflows: { issue: { ...flow, steps: [...flow.steps.slice(0, -1), review, flow.steps.at(-1)!] } },
    };
    await run(waiting(where));
    await run(Effect.flatMap(Store, s => Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, step: 'review' }))));
    const watching = makeWatchHost();
    await watching.serve({
      name: 'a',
      repo: 'acme/app',
      every: 5,
      data: where.data,
      graph: twice,
      tracker: 'folder',
      drive: instruction => run(runInstruction(twice, instruction, true)),
    });
    const move = { id: 'run-7', reply: 7, at: '2026-10-16T00:00:05.000Z', move: 'pass' } as const;
    const moveTwice = async (keys: [string, string]) => {
      await callAs('github')(engine.moveRun, { ...move, key: keys[0] });
      await run(syncIssue(twice, { issue: 7, marked: true }).pipe(Effect.ignore));
      await callAs('github')(engine.moveRun, { ...move, key: keys[1] });
      await run(syncIssue(twice, { issue: 7, marked: true }).pipe(Effect.ignore));
      const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
      return [stored?.step, stored?.status];
    };
    const once = await moveTwice(['7:approved:a', '7:approved:a']);
    await run(Effect.flatMap(Store, s => Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, step: 'review' }))));
    const both = await moveTwice(['7:approved:b', '7:merged:c']);
    await watching.stop();
    expect([once, both]).toEqual([
      ['merge', 'waiting'],
      ['merge', 'done'],
    ]);
  });

  it('records the approval that ends a run at its final human wait as an event the run heard', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    const at = '2026-10-16T00:00:05.000Z';
    say(where, { id: 'a', issue: 8, kind: 'approved', actor: 'morgan', trusted: true, at });
    const call = makeRunCall('move', { issue: 7, at, input: { move: 'pass' } });
    await run(runInstruction(merging, call));
    const heard = readTrace(where.data, 'run-7').flatMap(t => ('event' in t ? [t.event.kind] : []));
    expect([(await run(Effect.flatMap(Store, s => s.get('run-7'))))?.status, heard.includes('approved')]).toEqual([
      'done',
      true,
    ]);
  });

  it('ends a run stopped before its step at the time of the event behind the stop', async () => {
    const where = world();
    const { run } = services(where, []);
    const flow = merging.workflows.issue;
    const begun = begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' });
    const source = { origin: 'github', actor: 'github', trusted: true };
    const at = '2026-10-16T00:00:05.000Z';
    const stop = { id: 's', at, verb: 'stop', run: 'run-7', issue: 7, input: { why: 'closed' }, source };
    await run(
      Effect.andThen(
        Effect.flatMap(Store, s => s.put(begun)),
        queueVerbCall(begun, stop)
      )
    );
    const ended = await run(driveStored(flow, begun, merging));
    expect([ended.status, ended.ended]).toEqual(['stopped', at]);
  });

  it('stops the run a stop names even when the stop is dated at or before the run start', async () => {
    const where = world();
    const { run } = services(where, []);
    const flow = merging.workflows.issue;
    const at = '2026-10-16T00:00:01.000Z';
    const begun = begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: at });
    const source = { origin: 'comments', actor: 'morgan', trusted: true };
    const stop = { id: 's', at, verb: 'stop', run: 'run-7', issue: 7, input: { why: 'not now' }, source };
    await run(
      Effect.andThen(
        Effect.flatMap(Store, s => s.put(begun)),
        queueVerbCall(begun, stop)
      )
    );
    const ended = await run(driveStored(flow, begun, merging));
    expect([ended.status, ended.reason]).toEqual(['stopped', 'not now']);
  });

  it('stops an engine-parked run a stop names even when the stop is dated at the run start', async () => {
    const where = world();
    const { run } = services(where, []);
    const at = '2026-10-16T00:00:01.000Z';
    const begun = begin(merging.workflows.issue, { id: 'run-7', subject: makeIssueSubject(7), started: at });
    const parked = {
      ...begun,
      definition: merging.definition!,
      status: 'waiting' as const,
      waiting: { on: 'engine' as const },
      retried: true as const,
    };
    const source = { origin: 'comments', actor: 'morgan', trusted: true };
    const stop = { id: 's', at, verb: 'stop', run: 'run-7', issue: 7, input: { why: 'not now' }, source };
    await run(
      Effect.andThen(
        Effect.flatMap(Store, s => s.put(parked)),
        queueVerbCall(parked, stop)
      )
    );
    await run(syncIssue(merging, { issue: 7, marked: true }));
    const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
    expect([stored?.status, stored?.reason]).toEqual(['stopped', 'not now']);
  });

  it('refuses a change command whose time is not a real UTC time, and keeps every time to the millisecond', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    const watching = makeWatchHost();
    await watching.serve({
      name: 'a',
      repo: 'acme/app',
      every: 5,
      data: where.data,
      graph: merging,
      tracker: 'folder',
      drive: instruction => run(runInstruction(merging, instruction, true)),
    });
    const tell = (at: string) =>
      callAs('teller')(engine.tellRun, { id: 'run-7', text: 'hi', at }).then(
        () => 'told',
        () => 'refused'
      );
    const seen = [
      await tell('not-a-time'),
      await tell('2026-10-16T02:00:00+02:00'),
      await tell('2026-02-30T00:00:00Z'),
      await tell('2026-10-16T00:00:07Z'),
    ];
    await watching.stop();
    const ats = readTrace(where.data, 'run-7').flatMap(t => ('call' in t ? [t.call.at] : []));
    expect([seen, ats]).toEqual([['refused', 'refused', 'refused', 'told'], ['2026-10-16T00:00:07.000Z']]);
  });

  it('places the reply where the plugin says, and reads nothing from a subject', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    const watching = makeWatchHost();
    await watching.serve({
      name: 'a',
      repo: 'acme/app',
      every: 5,
      data: where.data,
      graph: merging,
      tracker: 'folder',
      drive: instruction => run(runInstruction(merging, instruction, true)),
    });
    const tell = callAs('teller');
    await tell(engine.tellRun, { id: 'run-7', text: 'one', comment: 'c1', reply: 8 } as never);
    await tell(engine.tellRun, { id: 'run-7', text: 'two', comment: 'c2', subject: '1e2' } as never);
    await watching.stop();
    const placed = readTrace(where.data, 'run-7').flatMap(t =>
      'call' in t ? [[t.call.input.text, t.call.on ?? t.call.issue]] : []
    );
    expect(placed).toEqual([
      ['one', 8],
      ['two', 7],
    ]);
  });

  it('checks command permission against the person a plugin names, not the plugin', async () => {
    const where = world();
    const { run } = services(where, []);
    const guarded = { ...merging, commands: { stop: ['morgan'] } };
    await run(waiting(where));
    const watching = makeWatchHost();
    await watching.serve({
      name: 'a',
      repo: 'acme/app',
      every: 5,
      data: where.data,
      graph: guarded,
      tracker: 'folder',
      drive: instruction => run(runInstruction(guarded, instruction, true)),
    });
    const stop = (actor: string) =>
      callAs('github')(engine.stopRun, { id: 'run-7', why: 'closed', actor }).then(
        () => 'queued',
        (e: { reason: string }) => e.reason
      );
    const seen = [await stop('mallory'), await stop('morgan')];
    await watching.stop();
    expect(seen).toEqual(['Only morgan may use stop.', 'queued']);
  });

  it('waits for the issue gate before a command starts a run', async () => {
    const where = world();
    const { run } = services(where, []);
    const gates = new Map<string, Semaphore.Semaphore>();
    const gate = getGate(gates, makeIssueSubject(7));
    await Effect.runPromise(Semaphore.take(gate, 1));
    const source = { origin: 'cli', actor: 'commander', trusted: true } as const;
    const call = {
      verb: 'start',
      workflow: 'issue',
      issue: 7,
      input: {},
      id: 'c',
      at: new Date().toISOString(),
      source,
    };
    const started = run(runInstruction(small, call, true, gates));
    await new Promise(done => setTimeout(done, 300));
    const before = await run(Effect.flatMap(Store, s => s.list()));
    await Effect.runPromise(Semaphore.release(gate, 1));
    await started;
    expect([before.length, (await run(Effect.flatMap(Store, s => s.list()))).length]).toEqual([0, 1]);
  });

  it('keeps gates and lookups apart for two plugins with the same item id', async () => {
    const where = world();
    const { run } = services(where, []);
    const github = makeSubject({ plugin: 'github' }, 7);
    const gates = new Map<string, Semaphore.Semaphore>();
    await Effect.runPromise(Semaphore.take(getGate(gates, github), 1));
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(small.workflows.issue!, { id: 'github-7', subject: github, started: '2026-10-16T00:00:01.000Z' }),
          definition: small.definition!,
          status: 'done',
          checkout: { branch: 'agentgraph/github-7', base: 'main' },
        })
      )
    );
    const call = {
      verb: 'start',
      workflow: 'issue',
      issue: 7,
      input: {},
      id: 'c',
      at: new Date().toISOString(),
      source: { origin: 'cli', actor: 'commander', trusted: true },
    };
    const started = await run(runInstruction(small, call, true, gates).pipe(Effect.timeout('5 seconds')));
    const branch = await run(findBranch(where.data, 7));
    expect([started.map(r => r.subject), branch]).toEqual([[makeIssueSubject(7)], undefined]);
  });

  it('drives a parent on another issue once a command ends the child it waits on', async () => {
    const where = world();
    writeIssueAt(
      issuePath(where.tracker, 8),
      '---\ntitle: Parent\nstate: open\nauthor: morgan\nlabels: []\n---\n\nP.\n'
    );
    const { run } = services(where, [[start('a'), reply()], asks]);
    const at = '2026-10-16T00:00:00.000Z';
    const parent = begin(small.workflows.issue!, { id: 'parent-8', subject: makeIssueSubject(8), started: at });
    const child = begin(small.workflows.issue!, { id: 'child-7', subject: makeIssueSubject(7), started: at });
    await run(
      Effect.flatMap(Store, s =>
        Effect.andThen(
          s.put({ ...parent, definition: small.definition!, status: 'waiting', waiting: { on: 'run', id: child.id } }),
          s.put({
            ...child,
            definition: small.definition!,
            parent: parent.id,
            status: 'waiting',
            waiting: { on: 'engine' },
            retried: true,
          })
        )
      )
    );
    const source = { origin: 'cli', actor: 'commander', trusted: true } as const;
    const call = {
      verb: 'stop',
      run: child.id,
      input: { why: 'enough' },
      id: 's',
      at: new Date().toISOString(),
      source,
    };
    await run(runInstruction(small, call, true, new Map(), (_, effect) => Effect.asVoid(effect)));
    const woken = readTrace(where.data, parent.id).filter(t => 'outcome' in t && t.outcome.kind === 'answer');
    expect([(await run(Effect.flatMap(Store, s => s.get(child.id))))?.status, woken.length]).toEqual(['stopped', 1]);
  });

  it('drives the parent once the session that holds a stopped child ends it', async () => {
    const where = world();
    writeIssueAt(
      issuePath(where.tracker, 8),
      '---\ntitle: Parent\nstate: open\nauthor: morgan\nlabels: []\n---\n\nP.\n'
    );
    const { run } = services(where, []);
    const at = '2026-10-16T00:00:00.000Z';
    const parent = begin(small.workflows.issue!, { id: 'parent-8', subject: makeIssueSubject(8), started: at });
    const child = {
      ...begin(small.workflows.issue!, { id: 'child-7', subject: makeIssueSubject(7), started: at }),
      definition: small.definition!,
      parent: parent.id,
    };
    await run(
      Effect.flatMap(Store, s =>
        Effect.andThen(
          s.put({ ...parent, definition: small.definition!, status: 'waiting', waiting: { on: 'run', id: child.id } }),
          s.put(child)
        )
      )
    );
    mkdirSync(join(where.data, '.locks'), { recursive: true });
    const release = await createLock(join(where.data, '.locks', `${child.id}.lock`));
    const source = { origin: 'cli', actor: 'commander', trusted: true } as const;
    const call = {
      verb: 'stop',
      run: child.id,
      input: { why: 'enough' },
      id: 's',
      at: new Date().toISOString(),
      source,
    };
    const stopping = run(runInstruction(small, call, true, new Map(), (_, effect) => Effect.asVoid(effect)));
    await new Promise(done => setTimeout(done, 300));
    await run(Effect.flatMap(Store, s => s.put({ ...child, status: 'stopped', ended: new Date().toISOString() })));
    await release();
    await stopping;
    const woken = readTrace(where.data, parent.id).filter(t => 'outcome' in t && t.outcome.kind === 'answer');
    expect(woken).toHaveLength(1);
  });

  it('lists runs by owned opaque subject across instances and rejects scalar filters', async () => {
    const [a, b] = [world(), world()];
    const put = (where: typeof a, id: string, subject?: Subject, done = false) =>
      services(where, []).run(
        Effect.flatMap(Store, store =>
          store.put({
            ...begin(merging.workflows.issue!, {
              id,
              ...(subject && { subject }),
              started: '2026-10-16T00:00:00.000Z',
            }),
            ...(done && { status: 'done' as const, ended: '2026-10-16T00:00:01.000Z' }),
          })
        )
      );
    await put(a, 'github-7', { plugin: 'github', id: '7' });
    await put(a, 'folder-7', { plugin: 'folder', id: '7' });
    await put(a, 'opaque', { plugin: 'github', id: 'task/blue' }, true);
    await put(a, 'free');
    await put(b, 'github-other', { plugin: 'github', id: '7' });
    const watching = makeWatchHost();
    const serve = (name: string, where: typeof a) =>
      watching.serve({
        name,
        repo: 'acme/app',
        every: 5,
        data: where.data,
        graph: merging,
        tracker: 'folder',
        drive: async () => [],
      });
    await serve('a', a);
    await serve('b', b);
    const call = callAs('reader');
    const ids = async (input: Parameters<typeof call<typeof engine.listRuns>>[1]) =>
      (await call(engine.listRuns, input)).map(r => r.id).toSorted();
    expect(await ids({ subject: { plugin: 'github', id: '7' } })).toEqual(['github-7', 'github-other']);
    expect(await ids({ instance: 'a', subject: { plugin: 'folder', id: '7' } })).toEqual(['folder-7']);
    expect(await ids({ subject: { plugin: 'github', id: 'task/blue' }, live: false })).toEqual(['opaque']);
    expect(await ids({ instance: 'a', workflow: 'issue', live: true })).toEqual(['folder-7', 'free', 'github-7']);
    expect(await ids({ instance: 'a' })).toEqual(['folder-7', 'free', 'github-7', 'opaque']);
    await expect(call(engine.listRuns, { subject: '7' } as never)).rejects.toThrow();
    await watching.stop();
  });

  it('refuses a run id two instances share unless the call names the instance', async () => {
    const [a, b] = [world(), world()];
    for (const where of [a, b]) await services(where, []).run(waiting(where));
    const watching = makeWatchHost();
    const serve = (name: string, where: ReturnType<typeof world>) =>
      watching.serve({
        name,
        repo: 'acme/app',
        every: 5,
        data: where.data,
        graph: merging,
        tracker: 'folder',
        drive: async () => [],
      });
    await serve('b', b);
    await serve('a', a);
    const call = callAs('reader');
    const seen = [
      await call(engine.readRun, { id: 'run-7' }).catch((e: { reason: string }) => e.reason),
      (await call(engine.readRun, { id: 'run-7', instance: 'a' })).run.id,
      (await call(engine.listRuns, { instance: 'b' })).length,
    ];
    await watching.stop();
    expect(seen).toEqual(['run run-7 is in b and a; name the instance', 'run-7', 1]);
  });

  it('writes plugin lines to the trace with the caller as plugin and refuses a missing run or large data', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    const watching = makeWatchHost();
    let seen: unknown[] = [];
    await watching.serve({
      name: 'a',
      repo: 'acme/app',
      every: 5,
      data: where.data,
      graph: merging,
      tracker: 'folder',
      drive: async () => [],
    });
    const write = (input: object) =>
      callAs('noter')(engine.writeTrace, input as never).catch((e: { reason: string }) => e.reason);
    seen = [
      await write({ id: 'run-7', data: { kind: 'note', n: 1 } }),
      await write({ id: 'run-7', data: 'two', plugin: 'other' }),
      await write({ id: 'nope', data: null }),
      await write({ id: 'run-7', data: 'x'.repeat(16_384) }),
    ];
    await watching.stop();
    const lines = readTrace(where.data, 'run-7').filter(t => 'plugin' in t && 'data' in t);
    expect([seen, lines]).toEqual([
      [
        { at: expect.any(String) },
        { at: expect.any(String) },
        'no run nope',
        'trace data from plugin noter is over 16 KiB',
      ],
      [
        { at: expect.any(String), step: 'merge', plugin: 'noter', data: { kind: 'note', n: 1 } },
        { at: expect.any(String), step: 'merge', plugin: 'noter', data: 'two' },
      ],
    ]);
  });

  it('refuses to end the session of a run that waits', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    const watching = makeWatchHost();
    await watching.serve({
      name: 'a',
      repo: 'acme/app',
      every: 5,
      data: where.data,
      graph: merging,
      tracker: 'folder',
      drive: instruction => run(runInstruction(merging, instruction, true)),
    });
    const refused = await callAs('ender')(engine.endSession, { id: 'run-7', why: 'enough' }).catch(
      (e: { reason: string }) => e.reason
    );
    await watching.stop();
    expect(refused).toBe('cancel does not apply to run run-7 while it is waiting');
  });

  it('archives an ended run once, refuses commands on it, unarchives it and starts on: archived workflows per archive', async () => {
    const where = world();
    const { run } = services(where, []);
    const retro = { ...merging.workflows.issue, name: 'retro', on: { archived: {} } };
    const graph = { ...merging, workflows: { ...merging.workflows, retro } };
    await run(waiting(where));
    const watching = makeWatchHost();
    await watching.serve({
      name: 'a',
      repo: 'acme/app',
      every: 5,
      data: where.data,
      graph,
      tracker: 'folder',
      drive: instruction => run(runInstruction(graph, instruction, true)),
    });
    const call = callAs('keeper');
    const reason = (e: { reason: string }) => e.reason;
    const live = await call(engine.archiveRun, { id: 'run-7' }).catch(reason);
    const end = (id: string) =>
      run(
        Effect.flatMap(Store, s => Effect.flatMap(s.get(id), r => s.put({ ...r!, status: 'done', ended: r!.started })))
      );
    await end('run-7');
    const archived = await call(engine.archiveRun, { id: 'run-7' });
    const again = await call(engine.archiveRun, { id: 'run-7' });
    const retros = async () =>
      (await call(engine.listRuns, { workflow: 'retro' })).filter(isOnSubject).map(r => r.subject.id);
    const once = await retros();
    const refused = await Promise.all([
      call(engine.tellRun, { id: 'run-7', text: 'why?' }).catch(reason),
      call(engine.restartRun, { id: 'run-7' }).catch(reason),
    ]);
    const unarchived = await call(engine.unarchiveRun, { id: 'run-7' });
    const twice = await call(engine.unarchiveRun, { id: 'run-7' });
    await end((await call(engine.listRuns, { workflow: 'retro' }))[0]!.id);
    await call(engine.archiveRun, { id: 'run-7' });
    const after = await retros();
    await watching.stop();
    expect([
      live,
      archived.archived,
      again.archived,
      once,
      refused,
      unarchived.archived,
      twice.archived,
      after,
    ]).toEqual([
      'run run-7 is waiting; only an ended run can be archived',
      expect.any(String),
      archived.archived,
      ['7'],
      ['run run-7 is archived', 'run run-7 is archived'],
      undefined,
      undefined,
      ['7', '7'],
    ]);
  });

  it('refuses a tell that an archive overtakes between its first look and the run lock', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    await run(endRun('run-7'));
    let fired = false;
    const archive = runInstruction(merging, makeRunCall('archive'));
    const told = await run(
      Effect.flatMap(Store, store => {
        const lock = (name: string) =>
          name === 'run-7' && !fired && (fired = true)
            ? Effect.andThen(Effect.orDie(archive), store.lock(name))
            : store.lock(name);
        const tell = makeRunCall('answer', { input: { text: 'why?', comment: 'c1' } });
        return Effect.result(runInstruction(merging, tell).pipe(Effect.provideService(Store, { ...store, lock })));
      })
    );
    const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
    expect([Result.isFailure(told) && told.failure.message, stored?.archived, stored?.pendingCalls]).toEqual([
      'run run-7 is archived',
      expect.any(String),
      undefined,
    ]);
  });

  it('keeps archive, unarchive and the workflows an archive starts to who the commands allow', async () => {
    const where = world();
    const { run } = services(where, []);
    const retro = { ...merging.workflows.issue, name: 'retro', on: { archived: {}, issue_comment: {} } };
    const lesson = { ...merging.workflows.issue, name: 'lesson', on: { archived: {}, issue_comment: {} } };
    const graph = {
      ...merging,
      workflows: { ...merging.workflows, retro, lesson },
      commands: { archive: ['morgan', 'ana'], unarchive: false, lesson: ['ana'] },
    };
    await run(waiting(where));
    await run(endRun('run-7'));
    const as = (actor: string, verb: string) =>
      run(
        Effect.result(runInstruction(graph, makeRunCall(verb, { source: { origin: 'cli', actor, trusted: true } })))
      ).then(r => (Result.isFailure(r) ? r.failure.message : r.success[0]?.archived && 'archived'));
    const seen = [await as('keeper', 'archive'), await as('morgan', 'archive'), await as('morgan', 'unarchive')];
    const started = (await run(Effect.flatMap(Store, s => s.list()))).map(r => r.workflow).toSorted();
    expect([seen, started]).toEqual([
      ['Only morgan, ana may use archive.', 'archived', 'unarchive is turned off here.'],
      ['issue', 'retro'],
    ]);
  });

  it('starts an on: archived workflow on the archived run subject as given, with text that names only the run', async () => {
    const where = world();
    const { run } = services(where, []);
    const graph = makeArchivedGraph(['retro']);
    const subject = { plugin: 'folder', id: 'q3/plan' };
    const ended = { ...begin(merging.workflows.issue, { id: 'run-n', subject, started: '2026-10-16T00:00:01.000Z' }) };
    await run(Effect.flatMap(Store, s => s.put({ ...ended, status: 'stopped', reason: 'out of time' })));
    await run(runInstruction(graph, makeRunCall('archive', { run: 'run-n' })));
    const [retro] = (await run(Effect.flatMap(Store, s => s.list()))).filter(r => r.workflow === 'retro');
    const said = readTrace(where.data, retro!.id).flatMap(t =>
      'call' in t ? [[t.call.input.text, t.call.on ?? t.call.issue]] : []
    );
    expect([retro?.subject, said]).toEqual([
      subject,
      [['Run run-n of issue was archived. It ended stopped: out of time.', undefined]],
    ]);
  });

  it('refuses to archive a run owned by another source', async () => {
    const where = world();
    const { run } = services(where, []);
    const subject = { plugin: 'notes', id: 'q3/plan' };
    const ended = begin(merging.workflows.issue, { id: 'run-n', subject, started: '2026-10-16T00:00:01.000Z' });
    await run(Effect.flatMap(Store, s => s.put({ ...ended, status: 'stopped' })));
    const refused = await run(
      Effect.flip(runInstruction(makeArchivedGraph(['retro']), makeRunCall('archive', { run: 'run-n' })))
    );
    expect(refused.message).toBe('run run-n belongs to another subject owner');
    expect((await run(Effect.flatMap(Store, s => s.get('run-n'))))?.archived).toBeUndefined();
  });

  it('calls the status hooks for a run an archive starts', async () => {
    const where = world();
    const { run } = services(where, []);
    const seen: string[] = [];
    const graph = addTestHook(makeArchivedGraph(['retro']), {
      name: 'recorder',
      on: { status: ({ run }: { run: { workflow: string } }) => void seen.push(run.workflow) },
    });
    await run(waiting(where));
    await run(endRun('run-7'));
    await run(runInstruction(graph, makeRunCall('archive')));
    expect(seen).toContain('retro');
  });

  it('starts an on: archived workflow a live run held on a repeated archive, once', async () => {
    const where = world();
    const { run } = services(where, []);
    const graph = makeArchivedGraph(['retro']);
    await run(waiting(where));
    await run(endRun('run-7'));
    await run(putLiveRun(graph, 'retro'));
    const archive = () => run(Effect.result(runInstruction(graph, makeRunCall('archive'))));
    const first = await archive();
    const owed = (await run(Effect.flatMap(Store, s => s.get('run-7'))))?.pendingStarts;
    await run(endRun('retro-live'));
    await archive();
    await archive();
    const retros = (await run(Effect.flatMap(Store, s => s.list()))).filter(r => r.workflow === 'retro');
    const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
    expect([Result.isSuccess(first), owed, retros.length, stored?.pendingStarts]).toEqual([
      true,
      ['retro'],
      2,
      undefined,
    ]);
  });

  it('starts the second on: archived workflow on the next engine pass when only the first could start', async () => {
    const where = world();
    const { run } = services(where, []);
    const graph = makeArchivedGraph(['retro', 'lesson']);
    await run(waiting(where));
    await run(endRun('run-7'));
    await run(putLiveRun(graph, 'lesson'));
    const [archived] = await run(runInstruction(graph, makeRunCall('archive')));
    const count = async () =>
      (await run(Effect.flatMap(Store, s => s.list())))
        .map(r => r.workflow)
        .filter(name => name !== 'issue')
        .toSorted();
    const before = await count();
    await run(endRun('lesson-live'));
    await run(scanIssuesAndRunningRuns(graph));
    await run(scanIssuesAndRunningRuns(graph));
    const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
    expect([archived?.pendingStarts, before, await count(), stored?.pendingStarts]).toEqual([
      ['lesson'],
      ['lesson', 'retro'],
      ['lesson', 'lesson', 'retro'],
      undefined,
    ]);
  });

  it('holds the run lock while it writes the first status of a command-started run', async () => {
    const where = world();
    const locks = join(where.data, '.locks');
    const held: string[][] = [];
    const { run } = services(where, []);
    const graph = addTestHook(small, { name: 'recorder', on: { status: () => void held.push(readdirSync(locks)) } });
    const source = { origin: 'cli', actor: 'commander', trusted: true } as const;
    const call = {
      verb: 'start',
      workflow: 'issue',
      issue: 7,
      input: {},
      id: 'c',
      at: new Date().toISOString(),
      source,
    };
    const [started] = await run(runInstruction(graph, call, true));
    expect(held.map(names => names.includes(`${started!.id}.lock`))).toEqual([true]);
  });

  it('refuses a start at a step the workflow does not have', async () => {
    const where = world();
    const { run } = services(where, []);
    const source = { origin: 'cli', actor: 'commander', trusted: true } as const;
    const input = { step: 'nonexistent' };
    const call = { verb: 'start', workflow: 'issue', issue: 7, input, id: 'c', at: new Date().toISOString(), source };
    const refused = await run(Effect.flip(runInstruction(small, call, true)));
    expect([refused.message, (await run(Effect.flatMap(Store, s => s.list()))).length]).toEqual([
      'issue has no step nonexistent',
      0,
    ]);
  });
});

describe('named delivery', () => {
  const flow = merging.workflows.issue;
  const putRun = (more: Partial<Run> = {}) =>
    Effect.flatMap(Store, s =>
      Effect.as(
        s.put({
          ...begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
          definition: merging.definition!,
          ...more,
        }),
        undefined
      )
    );
  const readRun = Effect.flatMap(Store, s => s.get('run-7'));
  const readCalls = (id: string) =>
    Effect.flatMap(Store, s =>
      Effect.map(Stream.runCollect(s.read(id)), lines => lines.flatMap(t => ('call' in t ? [t.call] : [])))
    );
  const queued = { fork: () => Effect.void };

  it('stops an engine-parked run with a stop that names only the issue', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(putRun({ status: 'waiting', waiting: { on: 'engine' }, retried: true }));
    await run(runInstruction(merging, makeCliCall('stop', { issue: 7, input: { why: 'enough' } })));
    expect(await run(readRun)).toMatchObject({ status: 'stopped', reason: 'enough' });
  });

  it('takes only a stop on a running run, and both for a session that asks for queued calls', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(putRun());
    const told = makeCliCall('answer', { issue: 7, input: { text: 'use v2' } });
    await run(runInstruction(merging, told, true));
    const heard = await run(readCallOutcome(flow, (await run(readRun))!));
    await run(syncIssue(merging, { issue: 7, marked: true, ...queued }));
    const running = (await run(readRun))?.status;
    const stop = makeCliCall('stop', { issue: 7, input: { why: 'enough' } });
    await run(runInstruction(merging, stop, true));
    const both = await run(readCallOutcome(flow, (await run(readRun))!));
    await run(syncIssue(merging, { issue: 7, marked: true, ...queued }));
    expect([heard?.outcome, running, both?.outcome, (await run(readRun))?.status]).toEqual([
      { kind: 'answer', text: 'use v2' },
      'running',
      { kind: 'stop', why: 'enough' },
      'stopped',
    ]);
  });

  it('moves a run at a human wait with a move that names only the issue', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    await run(runInstruction(merging, makeCliCall('move', { issue: 7, input: { move: 'pass' } })));
    expect((await run(readRun))?.status).toBe('done');
  });

  it('does not turn a queued cancel into an answer to a plugin wait', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(putRun({ status: 'waiting', waiting: { why: 'checks are red' } }));
    const cancel = makeCliCall('cancel', { run: 'run-7', issue: 7 });
    const stored = (await run(readRun))!;
    await run(queueVerbCall(stored, cancel));
    const heard = await run(readCallOutcome(flow, stored));
    expect(heard).toBeUndefined();
  });

  it('delivers a queued call to the run it was queued for after the comment workflows change', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(putRun());
    const cancel = makeCliCall('cancel', { issue: 7, workflow: 'issue' });
    await run(runInstruction(merging, cancel, true));
    const quiet = { ...flow, on: {} };
    const heard = await run(readCallOutcome(quiet, (await run(readRun))!));
    expect([heard?.outcome, (await run(readCalls('run-7'))).map(c => c.run)]).toEqual([
      { kind: 'ask', question: 'Cancelled. Answer with how to go on from here, or stop the run.' },
      ['run-7'],
    ]);
  });

  it('returns the run of an accepted call again when a retry comes after the run moved on', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    const move = makeCliCall('move', { issue: 7, input: { move: 'pass' } });
    await run(runInstruction(merging, move));
    const again = await run(runInstruction(merging, move));
    expect([again.map(r => [r.id, r.status]), (await run(readCalls('run-7'))).length]).toEqual([
      [['run-7', 'done']],
      1,
    ]);
  });

  it('queues a call on the run it names even when the same id was accepted on another run', async () => {
    const where = world();
    const { run } = services(where, []);
    const other = { ...flow, name: 'other' };
    const both = { ...merging, workflows: { ...merging.workflows, other } };
    await run(waiting(where));
    await run(
      Effect.flatMap(Store, s =>
        Effect.flatMap(s.get('run-7'), r =>
          s.put({ ...r!, id: 'run-8', workflow: 'other', started: '2026-10-16T00:00:02.000Z' })
        )
      )
    );
    const stop = (id: string) => makeCliCall('stop', { id: '7:closed:a', run: id, issue: 7, input: { why: 'closed' } });
    await run(runInstruction(both, stop('run-7'), true));
    const [second] = await run(runInstruction(both, stop('run-8'), true));
    expect([second?.id, (await run(readCalls('run-8'))).map(c => c.id)]).toEqual(['run-8', ['7:closed:a']]);
  });

  it('ignores an issue-only stop dated before the last move of a parked run, but not a stop that names it', async () => {
    const where = world();
    const { run } = services(where, []);
    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    const parked = { status: 'waiting', waiting: { on: 'engine' }, retried: true, started: ago(60) } as const;
    await run(putRun(parked));
    const stored = (await run(readRun))!;
    const moved = { ...makeOutcomeLine('implement', { kind: 'ask', question: 'Which file?' }, stored), at: ago(20) };
    await run(Effect.flatMap(Store, s => s.trace('run-7', moved)));
    const stop = (more: Partial<VerbCall>) => makeCliCall('stop', { issue: 7, at: ago(40), ...more });
    await run(runInstruction(merging, stop({}), true));
    await run(syncIssue(merging, { issue: 7, marked: true, ...queued }));
    const kept = (await run(readRun))?.status;
    await run(runInstruction(merging, stop({ run: 'run-7' }), true));
    await run(syncIssue(merging, { issue: 7, marked: true, ...queued }));
    expect([kept, (await run(readRun))?.status]).toEqual(['waiting', 'stopped']);
  });

  it('leaves a plugin wait of a workflow that comments do not reach to its hooks when a router exists', async () => {
    const where = world();
    const { run } = services(where, []);
    const quiet = { ...flow, on: {} };
    await run(putRun({ status: 'waiting', waiting: { why: 'checks are red' } }));
    const stored = (await run(readRun))!;
    const heard = async (verb: string) => {
      await run(queueVerbCall(stored, makeCliCall(verb, { run: 'run-7', issue: 7 })));
      const asked: string[] = [];
      const read = readCallOutcome(quiet, stored).pipe(Effect.provide(spySubjects(tag => void asked.push(tag))));
      return [(await run(read))?.outcome, asked.length];
    };
    expect([await heard('cancel'), await heard('stop')]).toEqual([
      [undefined, 0],
      [{ kind: 'stop', why: 'a human said stop' }, 0],
    ]);
  });

  it('refuses a retried resume once commands turn resume off', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(putRun({ status: 'waiting', waiting: { on: 'engine' }, retried: true }));
    const resume = makeCliCall('resume', { run: 'run-7', issue: 7 });
    await run(runInstruction(merging, resume, true));
    const off = { ...merging, commands: { resume: false } };
    const refused = await run(Effect.flip(runInstruction(off, resume, true)));
    expect(refused.message).toBe('resume is turned off here.');
  });

  it('never returns a run for a call that names neither a run nor an issue', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(putRun());
    const stop = makeCliCall('stop', { id: 'k', run: 'run-7', issue: 7 });
    await run(runInstruction(merging, stop, true));
    const { run: _run, issue: _issue, ...loose } = stop;
    const refused = await run(Effect.flip(runInstruction(merging, loose, true)));
    expect(refused.message).toBe('no run undefined');
  });

  it('hands a run an answer to an issue with no live run its call, but not a restart that started it', async () => {
    const answered = world();
    const one = services(answered, []);
    const told = makeCliCall('answer', { issue: 7, input: { text: 'go' } });
    const [begun] = (await one.run(runInstruction(merging, told, true))).filter(isOnSubject);
    const heard = await one.run(readCallOutcome(flow, begun!));
    const restarted = world();
    const two = services(restarted, []);
    await two.run(putRun({ status: 'done', ended: '2026-10-16T00:00:02.000Z' }));
    const restart = makeCliCall('restart', { issue: 7, input: { step: 'implement' } });
    const [again] = (await two.run(runInstruction(merging, restart, true))).filter(isOnSubject);
    const calls = await two.run(readCalls(again!.id));
    expect([
      heard?.outcome,
      again!.id === 'run-7',
      calls.map(c => c.verb),
      await two.run(readCallOutcome(flow, again!)),
    ]).toEqual([{ kind: 'answer', text: 'go' }, false, ['restart'], undefined]);
  });
});
