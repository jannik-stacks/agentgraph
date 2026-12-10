import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeRunGraph, type Graph } from '../src/folder.ts';
import { formatRaise, readLimits } from '../src/plugins/limits.ts';
import type { Event } from '../src/plugins/events.ts';
import { ConfigProvider, Effect, Layer, Stream } from 'effect';
import { Session } from '../src/session.ts';
import type { RequestHost } from '../src/plugin.ts';
import { readSubject, writeSubject } from '../src/subjects.ts';
import { fileStore, Store, writeFileAtomic } from '../src/store.ts';
import { SessionStop } from '../src/schemas.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { transition } from '../src/workflow.ts';
import { runSessionHooks } from '../src/run/events.ts';
import { fakeDocker, addTestHook, reply, start, withLimits } from './fixtures.ts';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { driveStored, fresh, graph, makeTestEvent, readTrace, services, syncWithStarts, w, world } from './world.ts';

const base = { usdPerRun: 10, minutes: 30 };
const readStored = (where: ReturnType<typeof world>) => {
  const file = join(where.data, 'plugins', 'limits', 'run-7.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
};
const max = { usdPerRun: 60, minutes: 30 };
const labelled = (label: string, actor = 'morgan', trusted = true, kind: Event['kind'] = 'label') =>
  makeTestEvent({ issue: 7, kind, actor, trusted, at: '2026-11-11T10:00:00.000Z', label });
const issue = (...events: Event[]) => ({
  labels: [...new Set(events.filter(m => m.kind === 'label').map(m => m.label!))],
  events,
});

describe('issue limits', () => {
  it('keeps the graph values without labels', () => {
    expect(readLimits(base, max, issue())).toEqual({ usdPerRun: { value: 10 }, minutes: { value: 30 } });
  });

  it('takes a trusted label up to max, with who set it', () => {
    expect(readLimits(base, max, issue(labelled('agent:usd-per-run:40'), labelled('agent:minutes:12')))).toEqual({
      usdPerRun: {
        value: 40,
        label: { name: 'agent:usd-per-run:40', actor: 'morgan', at: '2026-11-11T10:00:00.000Z' },
      },
      minutes: { value: 12, label: { name: 'agent:minutes:12', actor: 'morgan', at: '2026-11-11T10:00:00.000Z' } },
    });
  });

  it.each([
    ['a bot or untrusted actor', [labelled('agent:usd-per-run:40', 'agentgraph[bot]', false)]],
    [
      'a label whose last change is untrusted',
      [labelled('agent:usd-per-run:40'), labelled('agent:usd-per-run:40', 'outsider', false)],
    ],
    ['a label set by no event', []],
  ])('ignores %s', (_, events) => {
    expect(readLimits(base, max, { labels: ['agent:usd-per-run:40'], events })).toMatchObject({
      usdPerRun: { value: 10 },
    });
  });

  it.each([
    [
      [labelled('agent:usd-per-run:40'), labelled('agent:usd-per-run:50')],
      'agent:usd-per-run:40 and agent:usd-per-run:50 both set usd-per-run. Remove all but one.',
    ],
    [
      [labelled('agent:usd-per-run:90')],
      'agent:usd-per-run:90 is over the max usd-per-run of 60. Use 60 or less, or raise limits-max in settings.yaml to continue.',
    ],
    [
      [labelled('agent:minutes:45')],
      'agent:minutes:45 is over the max minutes of 30. Use 30 or less, or raise limits-max in settings.yaml to continue.',
    ],
    [[labelled('agent:usd-per-run:lots')], 'agent:usd-per-run:lots is not a number above 0.'],
    [[labelled('agent:minutes:0')], 'agent:minutes:0 is not a number above 0.'],
  ])('refuses %j', (events, why) => {
    expect(readLimits(base, max, issue(...events))).toEqual({ why });
  });

  it('lets a label lower a limit below the graph value, and ignores other agent: labels', () => {
    const read = readLimits(base, max, issue(labelled('agent:minutes:5'), labelled('agent:ready')));
    expect('minutes' in read && read.minutes.value).toBe(5);
  });

  it('puts the recorded values in the graph a run works with', () => {
    const graph = { limits: { minutes: 30, parallel: 2, sessions: 2 } } as Graph;
    expect(makeRunGraph(graph, { minutes: 12 }).limits).toEqual({ minutes: 12, parallel: 2, sessions: 2 });
    expect(makeRunGraph(graph, {})).toBe(graph);
  });

  it.each([
    [
      { usdPerRun: { value: 10 }, minutes: { value: 30 } },
      'usd-per-run',
      'from the limits key. Add agent:usd-per-run:15, up to the max of 60, to continue.',
    ],
    [
      { usdPerRun: { value: 40, label: { name: 'agent:usd-per-run:40', actor: 'm', at: '' } }, minutes: { value: 30 } },
      'usd-per-run',
      'from agent:usd-per-run:40. Replace agent:usd-per-run:40 with agent:usd-per-run:60, up to the max of 60, to continue.',
    ],
    [
      { usdPerRun: { value: 10 }, minutes: { value: 30 } },
      'minutes',
      'from the limits key, the max. Raise limits-max minutes in settings.yaml, then add a higher agent:minutes label to continue.',
    ],
    [
      { usdPerRun: { value: 10 }, minutes: { value: 30 } },
      'usd-per-run',
      'from the limits key. Add agent:usd-per-run:15 to continue.',
      Infinity,
    ],
  ] as const)('says how to raise %j %s', (run, key, text, usdPerRun = max.usdPerRun) => {
    expect(formatRaise({ ...max, usdPerRun }, run, key)).toBe(text);
  });
});

const capped = withLimits(graph, { 'usd-per-run': 0.4 }, { 'usd-per-run': 5 });

describe('a run at its limits', { timeout: 60_000 }, () => {
  beforeAll(() => fakeDocker().restore);
  const spent = [
    start('t1'),
    { type: 'usage', input: 1, output: 1, usd: 0.5 } as const,
    reply({ kind: 'comment', body: 'Brief' }),
  ];
  const over =
    'Spent $0.50 of the $0.4 usd-per-run limit, from the limits key. Add agent:usd-per-run:1, up to the max of 5, to continue.';
  const label = (where: ReturnType<typeof world>, name: string, as = 'morgan') =>
    Effect.runPromise(
      Effect.andThen(writeSubject(7, { kind: 'label', add: [name] }), readSubject(7)).pipe(
        Effect.provide(makeFolderLayer(where.tracker, as))
      )
    ).then(i => i.events.at(-1)!);

  it('waits instead of stopping once its spend reaches usd-per-run, and records the limits it ran with', async () => {
    const where = world();
    const { specs, run } = services(where, [spent]);
    const waited = await run(driveStored(w, fresh(), capped));
    expect(waited).toMatchObject({ step: 'triage', status: 'waiting', waiting: { why: over } });
    expect(readStored(where)).toEqual({ usdPerRun: { value: 0.4 }, minutes: { value: 1 } });
    expect([waited.minutes, waited.costNote]).toEqual([1, 'of $0.4']);
    expect(specs).toHaveLength(1);
    expect(
      readTrace(where.data, 'run-7').flatMap(t => ('plugin' in t && t.plugin === 'limits' ? [t.data] : []))
    ).toEqual([{ usdPerRun: { value: 0.4 } }]);
  });

  it.each([
    [0.39, 2, 'Done?'],
    [0.4, 1, undefined],
    [0.41, 1, undefined],
  ])('admits another session after spending $%s', async (usd, sessions, reason) => {
    const where = world();
    const usage = [
      start('t1'),
      { type: 'usage', input: 1, output: 1, usd } as const,
      reply({ kind: 'comment', body: 'Brief' }),
    ];
    const { specs, run } = services(where, [usage, [start('i1'), reply({ kind: 'ask', question: 'Done?' })]]);
    const result = await run(driveStored(w, fresh(), capped));
    expect([specs.length, result.reason]).toEqual([sessions, reason]);
  });

  it('goes on in the same run once a trusted label raises the limit', async () => {
    const where = world();
    const { specs, run } = services(where, [spent, [start('i1'), reply({ kind: 'ask', question: 'Done?' })]]);
    const waited = await run(driveStored(w, fresh(), capped));
    const raised = await label(where, 'agent:usd-per-run:3');
    const asked = await run(driveStored(w, waited, capped));
    expect(asked).toMatchObject({ id: 'run-7', status: 'waiting', reason: 'Done?' });
    expect(readStored(where)).toMatchObject({
      usdPerRun: {
        value: 3,
        label: { name: 'agent:usd-per-run:3', actor: 'morgan', at: raised.at },
      },
    });
    expect(specs.map(s => s.agent).slice(0, 2)).toEqual(['triager', 'triager']);
  });

  it.each([
    [true, 'waiting', 'Done?'],
    [false, 'waiting', undefined],
  ])('resumes on the next sync when a label changes, trusted %s', async (trusted, status, reason) => {
    const where = world();
    const file = join(where.data, 'plugins', 'limits', 'run-7.json');
    writeFileAtomic(file, 'invalid plugin data');
    const { run } = services(where, [spent, [start('i1'), reply({ kind: 'ask', question: 'Done?' })]]);
    await run(driveStored(w, fresh(), capped));
    await label(where, 'agent:usd-per-run:3', trusted ? 'morgan' : 'agentgraph[bot]');
    await syncWithStarts(where, run, capped);
    const after = await run(Effect.flatMap(Store, s => s.get('run-7')));
    expect([after?.status, after?.reason, after?.waiting]).toEqual([
      status,
      reason,
      reason ? undefined : { why: over },
    ]);
  });

  it('waits again without a session when a reply changed nothing', async () => {
    const where = world();
    const { specs, run } = services(where, [spent]);
    const waited = await run(driveStored(w, fresh(), capped));
    const again = await run(driveStored(w, transition(w, waited, { kind: 'answer', text: 'go on' }), capped));
    expect(again).toMatchObject({ status: 'waiting', waiting: { why: over }, feedback: 'go on' });
    expect(specs).toHaveLength(1);
  });

  it('waits before setup when a label is over max, and never clamps it', async () => {
    const where = world();
    await label(where, 'agent:usd-per-run:9');
    const { specs, commands, run } = services(where, []);
    const waited = await run(driveStored(w, fresh(), capped));
    expect(waited).toMatchObject({
      status: 'waiting',
      waiting: {
        why: 'agent:usd-per-run:9 is over the max usd-per-run of 5. Use 5 or less, or raise limits-max in settings.yaml to continue.',
      },
    });
    expect([specs.length, commands.length, readStored(where)]).toEqual([0, 0, undefined]);
  });

  it('goes on past the old limit with a raise label and no limits-max', async () => {
    const where = world();
    await label(where, 'agent:usd-per-run:80');
    const { run } = services(where, [spent]);
    const ran = await run(driveStored(w, fresh(), withLimits(graph, { 'usd-per-run': 0.4 })));
    expect(ran.waiting).toEqual({ on: 'engine' });
    expect(readStored(where)).toMatchObject({ usdPerRun: { value: 80, label: { name: 'agent:usd-per-run:80' } } });
  });

  it('waits on admission even in a quiet workflow', async () => {
    const where = world();
    const quiet = { ...w, on: { ...w.on, conflict: {} } };
    const { run } = services(where, [spent]);
    const stopped = await run(driveStored(quiet, fresh(), capped));
    expect(stopped).toMatchObject({ status: 'waiting', waiting: { why: over } });
  });

  const timingOut = (where: ReturnType<typeof world>) => {
    const seen = { opened: 0 };
    const late = Layer.succeed(Session, {
      open: () => {
        seen.opened++;
        return Stream.concat(Stream.make(start('t1')), Stream.fail(new SessionStop({ reason: 'timeout' })));
      },
    });
    const layer = Layer.mergeAll(
      makeFolderLayer(where.tracker),
      fileStore(where.data),
      hostSandbox(where.origin),
      late
    );
    const provide = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof layer>>) =>
      Effect.runPromise(
        effect.pipe(
          Effect.provide(layer),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { ...process.env, AGENTGRAPH_DATA: where.data } })
          )
        )
      );
    const drive = (r: Parameters<typeof driveStored>[1], h: Graph) => provide(driveStored(w, r, h));
    return { seen, drive, provide };
  };
  const withHook = (h: Graph, hook: { name: string; on: object }) => addTestHook(h, hook);

  it('waits on minutes after a timeout until a higher minutes label', async () => {
    const where = world();
    const { seen, drive } = timingOut(where);
    const timed = withLimits(graph, { 'usd-per-run': 0.4 }, { minutes: 5 });
    const waited = await drive(fresh(), timed);
    const why =
      'A command ran past the 1-minute limit, from the limits key. Add agent:minutes:2, up to the max of 5, to continue.';
    expect(waited).toMatchObject({
      status: 'waiting',
      waiting: { why },
    });
    expect(readStored(where)).toMatchObject({ timeout: true });
    const again = await drive(transition(w, waited, { kind: 'answer', text: '' }), timed);
    expect([again.waiting, seen.opened]).toEqual([{ why }, 1]);
    await label(where, 'agent:minutes:2');
    const raised = await drive(transition(w, again, { kind: 'answer', text: '' }), timed);
    expect([raised.minutes, readStored(where), seen.opened]).toEqual([
      2,
      expect.objectContaining({ timeout: true }),
      2,
    ]);
  });

  it('waits when the limits max minutes is below limits.minutes', async () => {
    const where = world();
    const { specs, run } = services(where, []);
    const low = withLimits(graph, { 'usd-per-run': 10 }, { minutes: 0.5 });
    const waited = await run(driveStored(w, fresh(), low));
    expect(waited.waiting).toEqual({ why: 'limits-max minutes is below limits.minutes 1.' });
    expect(specs).toHaveLength(0);
  });

  it('raises nothing when a hook writes a limit label', async () => {
    const where = world();
    const writer = {
      name: 'writer',
      on: {
        session: async (_: unknown, { write }: RequestHost) =>
          void (await write!(7, { kind: 'label', add: ['agent:usd-per-run:5'] })),
      },
    };
    const { specs, run } = services(where, [spent]);
    const written = withHook(capped, writer);
    const waited = await run(driveStored(w, fresh(), written));
    const again = await run(driveStored(w, transition(w, waited, { kind: 'answer', text: '' }), written));
    const labels = await run(readSubject(7));
    expect(labels.labels).toContain('agent:usd-per-run:5');
    expect(again).toMatchObject({ status: 'waiting', waiting: { why: over } });
    expect(specs).toHaveLength(1);
  });

  it('parks the run when a session hook throws', async () => {
    const where = world();
    const broken = {
      name: 'broken',
      on: {
        session: () => {
          throw new Error('boom');
        },
      },
    };
    const { specs, run } = services(where, [spent]);
    const waited = await run(driveStored(w, fresh(), withHook(graph, broken)));
    expect(waited).toMatchObject({
      status: 'waiting',
      waiting: { why: expect.stringMatching(/^the broken plugin failed: .*boom/) },
    });
    expect(specs).toHaveLength(0);
  });

  it('has no spend cap and parks a timeout as an engine error with plugins.limits false', async () => {
    const off = {
      ...graph,
      registry: { ...graph.registry, hooks: graph.registry.hooks.filter(h => h.plugin !== 'limits') },
    };
    const where = world();
    const file = join(where.data, 'plugins', 'limits', 'run-7.json');
    writeFileAtomic(file, 'invalid plugin data');
    const { run } = services(where, [spent, [start('i1'), reply({ kind: 'ask', question: 'Done?' })]]);
    const asked = await run(driveStored(w, fresh(), off));
    expect(readFileSync(file, 'utf8')).toBe('invalid plugin data');
    expect([asked.status, asked.reason, asked.minutes]).toEqual(['waiting', 'Done?', undefined]);
    const late = world();
    const { seen, drive } = timingOut(late);
    const parked = await drive(fresh(), off);
    expect([parked.waiting, seen.opened]).toEqual([{ on: 'engine' }, 2]);
  });

  it('lets no repo plugin clear a wait made by limits or raise its timeout', async () => {
    const where = world();
    const { drive, provide } = timingOut(where);
    const raiser = { name: 'raiser', on: { session: () => ({ minutes: 99 }) } };
    const timed = withHook(withLimits(graph, { 'usd-per-run': 0.4 }, { minutes: 5 }), raiser);
    const waited = await drive(fresh(), timed);
    expect([waited.waiting, waited.minutes]).toEqual([expect.objectContaining({ why: expect.any(String) }), 1]);
    const said = makeTestEvent({
      issue: 7,
      kind: 'comment',
      actor: 'morgan',
      trusted: true,
      at: '2026-11-11T10:00:00.000Z',
      comment: { id: '1', author: 'morgan', body: 'go', at: '2026-11-11T10:00:00.000Z' },
    });
    const cleared = await provide(runSessionHooks(timed, waited, { labels: [], events: [said] }));
    expect(cleared.wait).toMatch(/^A command ran past/);
  });
});
