import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { runInstruction } from '../src/run/instruction.ts';
import { syncIssue } from '../src/run/sync.ts';
import { readSubject } from '../src/subjects.ts';
import { findRunsWaitingOnPeople } from '../src/status.ts';
import { formatNextSteps } from '../src/plugins/next.ts';
import { Store } from '../src/store.ts';
import { begin } from '../src/workflow.ts';
import { makeTestGraph, reply, start, makeCliCall } from './fixtures.ts';
import { bodies, readTrace, services, settleLongAgo, world, driveStored } from './world.ts';
import { findStatus, issuePath, makeIssueSubject } from './kit.ts';
import { type Run, isOnSubject } from '../src/record.ts';

const small = makeTestGraph('graph');
const { branch: _branch, ...unbranched } = small.workflows.issue!;
const flow = {
  ...unbranched,
  name: 'retro',
  on: { conflict: {} },
  steps: unbranched.steps.map(s => ({ ...s, checks: [] })),
};
const graph = { ...small, workflows: { retro: flow } };
const parked = (id: string): Run => ({
  ...begin(flow, { id, subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
  definition: graph.definition!,
  status: 'waiting',
  waiting: { on: 'engine' },
  retried: true,
  feedback: 'Keep the original feedback.',
});

const asking = (id: string, reason: string): Run => {
  const { waiting: _waiting, ...rest } = parked(id);
  return { ...rest, reason };
};

describe('resume', () => {
  it.each(['id', 'parked'] as const)(
    'clears a parked retro without a word on the issue by %s',
    async selection => {
      const where = world();
      const { run, marks, specs } = services(where, [[start('r'), reply()]]);
      const original = {
        ...parked('retro-7'),
        sessions: { implement: { id: 'kept-session', home: join(where.root, 'home') } },
      };
      await run(Effect.flatMap(Store, store => store.put(original)));
      const resumed = await run(
        runInstruction(graph, selection === 'id' ? makeCliCall('resume', { run: 'retro-7' }) : makeCliCall('resume'))
      );
      expect(resumed).toHaveLength(1);
      expect(resumed[0]).toMatchObject({ id: 'retro-7', status: 'running', feedback: 'Keep the original feedback.' });
      expect(resumed[0]!.reason).toBeUndefined();
      expect(resumed[0]!.retried).toBeUndefined();
      const back = resumed.filter(isOnSubject)[0]!;
      expect((await run(driveStored(flow, back, graph))).status).toBe('done');
      expect(specs).toHaveLength(1);
      expect(specs[0]!.resume).toEqual(original.sessions.implement);
      expect(marks).toEqual([]);
      expect(bodies(await run(readSubject(7)))).toEqual(['/agent']);
      expect(readFileSync(issuePath(where.tracker, 7), 'utf8')).toContain('labels: []');
    },
    60_000
  );

  it.each(['cli', 'reply'] as const)(
    'keeps a retro problem off the issue and clears it by %s',
    async via => {
      const where = world();
      const { run } = services(where, []);
      const parentFlow = { ...flow, name: 'issue', on: { issue_comment: {} } };
      const combined = { ...graph, workflows: { ...graph.workflows, issue: parentFlow } };
      await services(where, [[start('i'), reply()]]).run(
        driveStored(
          parentFlow,
          begin(parentFlow, { id: 'issue-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:00.000Z' }),
          combined
        )
      );
      await run(settleLongAgo('issue-7'));
      const { waiting: _waiting, ...working } = parked('retro-7');
      const paused = await run(driveStored(flow, { ...working, status: 'running' }, combined));
      expect(paused.waiting).toMatchObject({ on: 'engine' });
      expect(bodies(await run(readSubject(7)))).toEqual(['/agent']);
      expect(findStatus(where.tracker, 7)).toBe('done');
      const next = services(where, [[start('r'), reply()]]);
      if (via === 'cli') await next.run(runInstruction(combined, makeCliCall('resume')));
      else {
        where.human('/agent retry', new Date(Date.now() + 1).toISOString());
        await next.run(syncIssue(combined, { issue: 7 }));
      }
      const after = await next.run(readSubject(7));
      expect(bodies(after)).toEqual(['/agent', ...(via === 'reply' ? ['/agent retry'] : [])]);
      expect(findStatus(where.tracker, 7)).toBe('done');
      expect(
        findRunsWaitingOnPeople([paused])
          .flatMap(r => formatNextSteps(r))
          .join('\n')
      ).toContain('retro-7 retro #7 is waiting: Stopped by an engine error.');
    },
    60_000
  );

  it('selects only engine errors when resuming all parked runs', async () => {
    const { run } = services(world(), []);
    const { retried: _retried, ...notRetried } = parked('not-retried');
    const runs: Run[] = [
      parked('retro-1'),
      { ...parked('retro-2'), waiting: { on: 'engine' } },
      asking('question', 'Which version?'),
      asking('cancelled', 'Cancelled by a person.'),
      { ...parked('done'), status: 'done' },
      { ...parked('running'), status: 'running' },
      notRetried,
    ];
    await run(Effect.flatMap(Store, store => Effect.forEach(runs, r => store.put(r))));
    expect((await run(runInstruction(graph, makeCliCall('resume')))).map(r => r.id)).toEqual(['retro-1', 'retro-2']);
    expect(await run(runInstruction(graph, makeCliCall('resume')))).toEqual([]);
  });

  it('leaves a locked run to its current driver', async () => {
    const { run } = services(world(), []);
    const before = parked('retro-7');
    await run(Effect.flatMap(Store, store => store.put(before)));
    const result = await run(
      Effect.gen(function* () {
        const store = yield* Store;
        yield* store.lock(before.id);
        return yield* Effect.result(runInstruction(graph, makeCliCall('resume', { run: before.id })));
      }).pipe(Effect.scoped)
    );
    expect(result).toMatchObject({ _tag: 'Failure', failure: { _tag: 'StoreError' } });
    expect(await run(Effect.flatMap(Store, store => store.get(before.id)))).toEqual(before);
  });

  it.each([
    ['missing', 'no run absent'],
    ['question', 'run question is not parked by an engine error'],
    ['unknown-step', 'the graph has no step retro/gone'],
  ])('rejects %s without changing the run', async (id, message) => {
    const { run } = services(world(), []);
    const before = id === 'question' ? asking(id, 'Which version?') : { ...parked(id), step: 'gone' };
    await run(Effect.flatMap(Store, store => store.put(before)));
    await expect(
      run(runInstruction(graph, makeCliCall('resume', { run: id === 'missing' ? 'absent' : id })))
    ).rejects.toThrow(message);
    expect(await run(Effect.flatMap(Store, store => store.get(id)))).toEqual(before);
  });
});

describe('an answer to an issue with a parked work run', () => {
  const { on: _on, ...work } = small.workflows.issue!;
  const routed = {
    ...small,
    workflows: {
      issue: { ...work, on: { issues: { label: 'agent:ready' } } },
      router: { ...work, name: 'router', on: { issue_comment: {} } },
    },
    agents: {
      ...small.agents,
      implementor: { ...small.agents.implementor!, tools: [...small.agents.implementor!.tools, 'workflow.tell'] },
    },
  };
  const issueRun: Run = { ...parked('issue-7'), workflow: 'issue', started: '2026-10-16T00:00:00.000Z' };

  it('answers the parked work run', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(Effect.flatMap(Store, store => store.put(issueRun)));
    await run(runInstruction(routed, makeCliCall('answer', { issue: 7, input: { text: 'Use hello.txt.' } })));
    const answered = readTrace(where.data, issueRun.id).flatMap(t =>
      'outcome' in t && t.outcome.kind === 'answer' ? [t.outcome.text] : []
    );
    const started = (await run(Effect.flatMap(Store, store => store.list()))).filter(r => r.workflow === 'router');
    expect([answered, started]).toEqual([['Use hello.txt.'], []]);
  });

  it('queues the answer on the work run while another driver holds it', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(Effect.flatMap(Store, store => store.put(issueRun)));
    await run(
      Effect.gen(function* () {
        yield* Effect.flatMap(Store, store => store.lock(issueRun.id));
        return yield* Effect.result(
          runInstruction(routed, makeCliCall('answer', { issue: 7, input: { text: 'Use hello.txt.' } }))
        );
      }).pipe(Effect.scoped)
    );
    const queued = readTrace(where.data, issueRun.id).flatMap(t => ('call' in t ? [t.call.input.text] : []));
    expect(queued).toEqual(['Use hello.txt.']);
  });
});
