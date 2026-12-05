import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Semaphore, Stream } from 'effect';
import { describe, expect, it } from 'vitest';
import { readDataDir, readPlugins } from '../src/plugin.ts';
import { makeProcessArgs } from '../src/serve.ts';
import { runGatedInstruction, runInstruction } from '../src/run/instruction.ts';
import { syncIssue } from '../src/run/sync.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { engine } from '../src/requests.ts';
import { Store } from '../src/store.ts';
import { begin } from '../src/workflow.ts';
import { queueVerbCall } from '../src/run/start.ts';
import { runSteps } from '../src/run/steps.ts';
import commander from './fixtures/remote/commander.ts';
import { merging, small, waiting } from './tick-fixtures.ts';
import { readTrace, services, world } from './world.ts';
import { reply, start } from './fixtures.ts';
import { callAs, git, issuePath, makeIssueSubject } from './kit.ts';

const dir = new URL('./fixtures/remote/', import.meta.url).pathname;
const data = Effect.runSync(readDataDir);

describe('engine commands', () => {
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
      let sweeps = 0;
      const watching = makeWatchHost();
      await watching.serve({
        name: 'a',
        repo: 'acme/app',
        every: 5,
        data: where.data,
        graph: small,
        tracker: 'folder',
        instancesChanged: { commander: more => registry.instancesChanged.commander!({ ...host, ...more }) },
        readEvents: async () => [],
        drive: instruction => run(runInstruction(small, instruction, undefined, true)),
        lap: () => {},
        sweep: () => void sweeps++,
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
      expect([result, sweeps, stored?.status, calls]).toEqual([
        {
          started: expect.objectContaining({ workflow: 'issue', parent: 'commander', status: 'running' }),
          read: id,
          listed: [id],
          told: id,
          missing: 'no run nope',
        },
        3,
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
      readEvents: async () => [],
      drive: instruction => run(runInstruction(merging, instruction, undefined, true)),
      lap: () => {},
      sweep: () => {},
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
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    const { specs, run } = services(where, [
      [start('f'), reply({ kind: 'comment', body: 'Will undo.' }, { kind: 'back', why: 'undo the greeting' })],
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
      readEvents: async () => [],
      drive: instruction => run(runInstruction(merging, instruction, undefined, true)),
      lap: () => {},
      sweep: () => {},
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
      readEvents: async () => [],
      drive: instruction => run(runInstruction(both, instruction, undefined, true)),
      lap: () => {},
      sweep: () => {},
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
      readEvents: async () => [],
      drive: instruction => run(runInstruction(twice, instruction, undefined, true)),
      lap: () => {},
      sweep: () => {},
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
    const ended = await run(runSteps(flow, begun, merging));
    expect([ended.status, ended.ended, ended.eventCursor]).toEqual(['stopped', at, at]);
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
      readEvents: async () => [],
      drive: instruction => run(runInstruction(merging, instruction, undefined, true)),
      lap: () => {},
      sweep: () => {},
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
      readEvents: async () => [],
      drive: instruction => run(runInstruction(merging, instruction, undefined, true)),
      lap: () => {},
      sweep: () => {},
    });
    const tell = callAs('teller');
    await tell(engine.tellRun, { id: 'run-7', text: 'one', comment: 'c1', reply: 8 } as never);
    await tell(engine.tellRun, { id: 'run-7', text: 'two', comment: 'c2', subject: '1e2' } as never);
    await watching.stop();
    const placed = readTrace(where.data, 'run-7').flatMap(t =>
      'call' in t ? [[t.call.input.text, t.call.issue]] : []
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
      readEvents: async () => [],
      drive: instruction => run(runInstruction(guarded, instruction, undefined, true)),
      lap: () => {},
      sweep: () => {},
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
    const gate = Semaphore.makeUnsafe(1);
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
    const started = run(runGatedInstruction(small, call, new Map([[7, gate]]), undefined, true));
    await new Promise(done => setTimeout(done, 300));
    const before = await run(Effect.flatMap(Store, s => s.list()));
    await Effect.runPromise(Semaphore.release(gate, 1));
    await started;
    expect([before.length, (await run(Effect.flatMap(Store, s => s.list()))).length]).toEqual([0, 1]);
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
        readEvents: async () => [],
        drive: async () => [],
        lap: () => {},
        sweep: () => {},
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
      readEvents: async () => [],
      drive: async () => [],
      lap: () => {},
      sweep: () => {},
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
      readEvents: async () => [],
      drive: instruction => run(runInstruction(merging, instruction, undefined, true)),
      lap: () => {},
      sweep: () => {},
    });
    const refused = await callAs('ender')(engine.endSession, { id: 'run-7', why: 'enough' }).catch(
      (e: { reason: string }) => e.reason
    );
    await watching.stop();
    expect(refused).toBe('cancel does not apply to run run-7 while it is waiting');
  });

  it('refuses a start at a step the workflow does not have', async () => {
    const where = world();
    const { run } = services(where, []);
    const source = { origin: 'cli', actor: 'commander', trusted: true } as const;
    const input = { step: 'nonexistent' };
    const call = { verb: 'start', workflow: 'issue', issue: 7, input, id: 'c', at: new Date().toISOString(), source };
    const refused = await run(Effect.flip(runInstruction(small, call, undefined, true)));
    expect([refused.message, (await run(Effect.flatMap(Store, s => s.list()))).length]).toEqual([
      'issue has no step nonexistent',
      0,
    ]);
  });
});
