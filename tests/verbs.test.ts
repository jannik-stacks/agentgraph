import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { makeIssueSubject } from './kit.ts';
import { getCallOutcome } from '../src/verbs.ts';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer, Stream } from 'effect';
import { describe, expect, it } from 'vitest';
import { runInstruction } from '../src/run/instruction.ts';
import { queueVerbCall } from '../src/run/events.ts';
import { syncIssue } from '../src/run/sync.ts';
import { begin } from '../src/workflow.ts';
import type { Subjects } from '../src/subjects.ts';
import type { Sandbox } from '../src/sandbox.ts';
import { Session } from '../src/session.ts';
import { fileStore, Store } from '../src/store.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { replaySession } from './doubles/session.ts';
import { makeCliCall, makeTell, reply, start } from './fixtures.ts';
import { closing, comment, fresh, readTrace, say, services, syncWithStarts, world, driveStored } from './world.ts';
import { merging, small, waiting } from './tick-fixtures.ts';
import type { SessionSpec } from '../src/schemas.ts';

const asks = (id: string) => [start(id), reply({ kind: 'ask', question: 'Continue?' })];

const replayStop = syncIssue(small, { issue: 7 });

const makeEngine = (where: ReturnType<typeof world>, during: (spec: SessionSpec) => boolean) => {
  const base = Layer.mergeAll(makeFolderLayer(where.tracker), fileStore(where.data), hostSandbox(where.origin));
  const session = Layer.effect(
    Session,
    Effect.gen(function* () {
      const context = yield* Effect.context<Subjects | Store | Sandbox | Session>();
      const s = yield* Session;
      return {
        open: (spec: SessionSpec, work: Parameters<typeof s.open>[1]) =>
          during(spec)
            ? Stream.unwrap(Effect.as(Effect.provide(replayStop, context).pipe(Effect.orDie), s.open(spec, work)))
            : s.open(spec, work),
      };
    })
  ).pipe(Layer.provide(Layer.mergeAll(base, replaySession([asks('a'), asks('b')]))));
  const layer = Layer.mergeAll(base, session);
  return <A, E>(effect: Effect.Effect<A, E, Subjects | Store | Session | Sandbox>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer)));
};

const stops = (data: string, id: string) =>
  readTrace(data, id).filter(t => 'outcome' in t && t.outcome.kind === 'stop').length;

describe('verbs', () => {
  it.each([
    { name: 'engine', waiting: { on: 'engine' as const } },
    { name: 'policy', waiting: { why: 'Budget held' } },
  ])('answers plain questions while preserving a $name wait', ({ waiting: gate }) => {
    const { subject: _subject, ...record } = fresh();
    const run = { ...record, status: 'waiting' as const, reason: 'Monitoring is unavailable', waiting: gate };
    const call = makeCliCall('input', { run: run.id, input: { text: 'Continue anyway' } });
    expect(getCallOutcome(small.workflows.issue!, { ...record, status: 'waiting', reason: 'Continue?' }, call)).toEqual(
      { kind: 'answer', text: 'Continue anyway' }
    );
    expect(
      getCallOutcome(small.workflows.issue!, { ...fresh(), status: 'waiting', reason: 'Continue?' }, call)
    ).toBeUndefined();
    expect(getCallOutcome(small.workflows.issue!, run, call)).toBeUndefined();
  });

  it.each(['sync', 'attempt'])('replays an old stop after a replacement started, in %s', async mode => {
    const where = world();
    const replayed: string[] = [];
    const run = makeEngine(where, spec => {
      const now = mode === 'attempt' && spec.prompt.includes('go again') && !replayed.length;
      if (now) replayed.push(spec.prompt);
      return now;
    });
    await syncWithStarts(where, run, small, { issue: 7 });
    const later = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
    say(where, comment(7, 'morgan', true, '/agent:stop', later(5)));
    await syncWithStarts(where, run, small, { issue: 7 });
    where.human('/agent go again', later(10));
    await syncWithStarts(where, run, small, { issue: 7 });
    if (mode === 'sync') await run(replayStop);
    const runs = await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })));
    const [first, second] = runs.toSorted((a, b) => a.started.localeCompare(b.started));
    expect({
      replayed: replayed.length,
      runs: runs.length,
      first: [first?.status, stops(where.data, first!.id)],
      second: [second?.status, stops(where.data, second!.id)],
    }).toEqual({
      replayed: mode === 'attempt' ? 1 : 0,
      runs: 2,
      first: ['stopped', 1],
      second: ['waiting', 0],
    });
  });
});

const stopped = async (where: ReturnType<typeof world>, run: ReturnType<typeof services>['run']) => {
  const r = await run(Effect.flatMap(Store, s => s.get('run-7')));
  const why = readTrace(where.data, 'run-7').flatMap(t =>
    'outcome' in t && t.outcome.kind === 'stop' ? [t.outcome.why] : []
  );
  return [r?.status, why];
};
const said = '2026-10-16T00:00:05.000Z';

describe('the stop paths', () => {
  it('still stops on the label coming off', async () => {
    const issue = merging.workflows.issue;
    const labelled = {
      ...merging,
      workflows: { issue: { ...issue, on: { ...issue.on, issues: { label: 'agent' } } } },
    };
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    say(where, { issue: 7, kind: 'unlabel', label: 'agent', actor: 'morgan', trusted: true, at: said });
    await syncWithStarts(where, run, labelled, { issue: 7 });
    expect(await stopped(where, run)).toEqual(['stopped', ['the agent label was removed']]);
  });

  it('still stops on the issue closing', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    say(where, closing(7, said));
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect(await stopped(where, run)).toEqual(['stopped', ['closed']]);
  });

  it('stops on a stop comment', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    say(where, comment(7, 'morgan', true, '/agent:stop not needed', said));
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect(await stopped(where, run)).toEqual(['stopped', ['not needed']]);
  });

  it('stops on the CLI', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    await run(runInstruction(merging, makeCliCall('stop', { issue: 7, input: { why: 'not needed' } })));
    expect(await stopped(where, run)).toEqual(['stopped', ['not needed']]);
  });

  it('stops on a tell from another run', async () => {
    const step = { ...merging.workflows.issue.steps[0]!, checks: [] };
    const router = { ...merging.workflows.issue, name: 'router', on: { issue_comment: {} }, steps: [step] };
    const kit = {
      ...merging,
      workflows: { ...merging.workflows, router },
      agents: { ...merging.agents, implementor: { ...merging.agents.implementor!, tools: ['workflow.tell'] } },
    };
    const where = world();
    const { run } = services(where, [[start('router'), reply(makeTell(7, ':stop not needed', ['issue', 'router']))]]);
    await run(waiting(where));
    await run(
      driveStored(
        router,
        begin(router, { id: 'router-7', subject: makeIssueSubject(7), started: fresh().started }),
        kit
      )
    );
    await syncWithStarts(where, run, kit, { issue: 7 });
    expect(await stopped(where, run)).toEqual(['stopped', ['not needed']]);
  });
});

describe('a tell queued twice', () => {
  const step = { ...merging.workflows.issue.steps[0]!, checks: [] };
  const router = { ...merging.workflows.issue, name: 'router', on: { issue_comment: {} }, steps: [step] };
  const kit = {
    ...merging,
    workflows: { ...merging.workflows, router },
    agents: { ...merging.agents, implementor: { ...merging.agents.implementor!, tools: ['workflow.tell'] } },
  };
  const tells = (data: string) => readTrace(data, 'run-7').filter(t => 'call' in t && t.call.source.origin === 'run');
  const answers = (data: string) =>
    readTrace(data, 'run-7').flatMap(t => ('outcome' in t && t.outcome.kind === 'answer' ? [t.outcome.text] : []));

  it('is written once when the sender replays it after losing its applied line', async () => {
    const where = world();
    const told = [start('router'), reply(makeTell(7, ' merge it', ['issue', 'router']))];
    const { run } = services(where, [told, told]);
    await run(waiting(where));
    const begun = begin(router, { id: 'router-7', subject: makeIssueSubject(7), started: fresh().started });
    await run(driveStored(router, begun, kit));
    const path = join(where.data, 'router-7', 'trace.jsonl');
    const kept = readFileSync(path, 'utf8')
      .split('\n')
      .filter(line => !line.includes('"applied"'));
    writeFileSync(path, kept.join('\n'));
    await run(Effect.flatMap(Store, s => s.put(begun)));
    await run(driveStored(router, begun, kit));
    expect(tells(where.data)).toHaveLength(1);
  });

  it('still acts once when the same call reaches the run twice', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    const call = {
      ...makeCliCall('answer', { id: 'tell-same', run: 'run-7', issue: 7, input: { text: 'merge it' } }),
      source: { origin: 'run', actor: 'router-7', trusted: true },
    } as const;
    await run(
      Effect.flatMap(Store, s => s.get('run-7')).pipe(
        Effect.flatMap(r => Effect.andThen(queueVerbCall(r!, call), queueVerbCall(r!, call)))
      )
    );
    await syncWithStarts(where, run, merging, { issue: 7 });
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect([tells(where.data).length, answers(where.data)]).toEqual([1, ['merge it']]);
  });

  it('takes a CLI answer queued on a run that comments do not reach', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    await run(Effect.flatMap(Store, s => Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, step: 'implement' }))));
    const { issue_comment: _, ...on } = merging.workflows.issue.on;
    const unrouted = { ...kit, workflows: { ...kit.workflows, issue: { ...kit.workflows.issue, on } } };
    const told = makeCliCall('answer', { run: 'run-7', input: { text: 'merge it' } });
    await run(runInstruction(unrouted, told, true));
    await run(syncIssue(unrouted, { issue: 7 }).pipe(Effect.ignore));
    expect(answers(where.data)).toEqual(['merge it']);
  });

  it('refuses a CLI answer to an ended run', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    await run(Effect.flatMap(Store, s => Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, status: 'stopped' }))));
    const told = makeCliCall('answer', { run: 'run-7', input: { text: 'merge it' } });
    const refused = await run(Effect.flip(runInstruction(kit, told, true)));
    const runs = await run(Effect.flatMap(Store, s => s.list()));
    expect([refused.message, runs.length]).toEqual(['no live run on #7 to answer', 1]);
  });

  it('still takes a waiting CLI call before a tell queued earlier', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    const tell = {
      ...makeCliCall('stop', { id: 'tell-first', run: 'run-7', issue: 7, input: { why: 'from the router' } }),
      source: { origin: 'run', actor: 'router-7', trusted: true },
    } as const;
    const cli = makeCliCall('stop', { run: 'run-7', issue: 7, input: { why: 'from the CLI' } });
    await run(
      Effect.flatMap(Store, s => s.get('run-7')).pipe(
        Effect.flatMap(r => Effect.andThen(queueVerbCall(r!, tell), queueVerbCall(r!, cli)))
      )
    );
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect(await stopped(where, run)).toEqual(['stopped', ['from the CLI']]);
  });
});

describe('comment commands', () => {
  it('lives outside src', () => {
    const files = readdirSync(join(import.meta.dirname, '..', 'src'), { recursive: true, encoding: 'utf8' }).filter(f =>
      f.endsWith('.ts')
    );
    const mark = /(?<![\w.-])\/agent(?![\w/-])/;
    const hits = files.filter(f => mark.test(readFileSync(join(import.meta.dirname, '..', 'src', f), 'utf8')));
    expect(hits).toEqual([]);
  });
});
