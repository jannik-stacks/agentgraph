import type { Subject } from '../src/event.ts';
import { describe, expect, it } from 'vitest';
import { engine, type PluginRequest, Refused } from '../src/plugin.ts';
import { comments, ReadComment } from '../examples/plugins/comments.ts';
import { Effect } from 'effect';
import { runInstruction } from '../src/run/instruction.ts';
import { syncIssue } from '../src/run/sync.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { Store } from '../src/store.ts';
import { begin } from '../src/workflow.ts';
import { small } from './tick-fixtures.ts';
import { graph, readTrace, services, takeStarts, world } from './world.ts';
import { callAs, makeIssueSubject } from './kit.ts';

const started = (id: string, status: string, at: string, workflow = 'issue', branch?: string) => ({
  id,
  status,
  started: at,
  workflow,
  subject: { plugin: 'folder', id: '7' },
  ...(branch && { branch }),
});
const on = { issue: { issue_comment: {} }, plan: { issue_comment: {} }, triage: { issues: {} } };

const read = async (
  body: string,
  runs: ReturnType<typeof started>[] = [started('run-1', 'waiting', '2026-12-01T00:00:00.000Z')],
  {
    router,
    commands,
    refuse,
    noTracker,
    ...extra
  }: {
    actor?: string;
    router?: string;
    commands?: Record<string, boolean | string[]>;
    comment?: string;
    at?: string;
    branch?: string;
    refuse?: Refused;
    noTracker?: boolean;
  } = {}
) => {
  const calls: unknown[][] = [];
  const instances = [
    {
      name: 'a',
      ...(!noTracker && { tracker: { plugin: 'folder' } }),
      on,
      ...(router && { router }),
      ...(commands && { commands }),
    },
  ];
  const call = async (request: PluginRequest, input: { subject?: Subject }) => {
    calls.push([request._tag, input]);
    if (request._tag === engine.listRuns._tag)
      return runs.filter(
        r =>
          input.subject === undefined ||
          (r.subject.id === input.subject.id && r.subject.plugin === input.subject.plugin)
      );
    if (request._tag === engine.readInstances._tag) return instances;
    if (refuse) throw refuse;
    return {};
  };
  const hook = comments().handles![ReadComment._tag]!.hook;
  const result = await hook({ instance: 'a', subject: '7', body, ...extra }, { call } as never);
  return { result, calls: calls.filter(([tag]) => tag !== engine.listRuns._tag && tag !== engine.readInstances._tag) };
};

const refusing = async (...given: Parameters<typeof read>) => {
  const { result, calls } = await read(...given);
  return [(result as { refused?: string }).refused, calls];
};

const to = { id: 'run-1', instance: 'a', reply: 7 };

describe('the comments example', () => {
  it.each([
    ['/agent stop doing X and do Y', 'stop doing X and do Y'],
    ['/agent restart is fine, just fix the test', 'restart is fine, just fix the test'],
    ['/agent cancel that, use v2', 'cancel that, use v2'],
    ['/agent: stop here', 'stop here'],
    ['/agent :restart', 'restart'],
    ['@agent stop', 'stop'],
    ['please @agent use v2', 'please use v2'],
  ])('tells the run the text after a space whatever its first word: %s', async (body, text) => {
    expect(await read(body)).toEqual({
      result: { command: 'answer' },
      calls: [[engine.tellRun._tag, { ...to, text }]],
    });
  });

  it.each([
    ['/agent:stop wrong issue', engine.stopRun, { why: 'wrong issue' }],
    ['/agent:stop', engine.stopRun, { why: 'a human said stop' }],
    ['/agent:cancel use v2', engine.endSession, { why: 'use v2' }],
    ['/agent:restart:implement.more please', engine.restartRun, { step: 'implement.more' }],
    ['/agent:restart', engine.restartRun, {}],
    ['/agent:move pass', engine.moveRun, { move: 'pass' }],
    ['/agent:move back not yet', engine.moveRun, { move: 'back', why: 'not yet' }],
  ])('turns a colon command into one engine call: %s', async (body, request, input) => {
    const { calls } = await read(body);
    expect(calls).toEqual([[request._tag, { ...to, ...input }]]);
  });

  it.each(['> /agent stop', '```\n/agent stop\n```', 'see docs/agent for more', 'thanks all'])(
    'calls nothing for quotes, fences and other words: %j',
    async body => {
      expect(await read(body)).toEqual({ result: {}, calls: [] });
    }
  );

  it.each([
    ['/agent:plan go', { text: 'go' }],
    ['/agent:plan', { text: '/agent:plan' }],
  ])('starts the workflow a command names: %s', async (body, input) => {
    expect((await read(body, [])).calls).toEqual([
      [engine.startRun._tag, { instance: 'a', workflow: 'plan', subject: '7', ...input }],
    ]);
  });

  it('tells the live run of the workflow a command names', async () => {
    const runs = [
      started('run-1', 'waiting', '2026-12-01T00:00:00.000Z', 'plan'),
      started('run-2', 'waiting', '2026-12-02T00:00:00.000Z', 'issue'),
    ];
    expect((await read('/agent:plan go', runs)).calls).toEqual([[engine.tellRun._tag, { ...to, text: 'go' }]]);
  });

  it('restarts the run of the workflow a command names at a step', async () => {
    const runs = [
      started('run-1', 'waiting', '2026-12-01T00:00:00.000Z', 'plan'),
      started('run-2', 'waiting', '2026-12-02T00:00:00.000Z', 'issue'),
    ];
    expect((await read('/agent:plan:restart:triage', runs)).calls).toEqual([
      [engine.restartRun._tag, { ...to, step: 'triage' }],
    ]);
  });

  it('retries the parked run on the subject, never starting a workflow called resume', async () => {
    const parked = {
      ...started('run-3', 'waiting', '2026-12-01T00:00:00.000Z'),
      retried: true,
      waiting: { on: 'engine' },
    };
    expect(
      (await read('/agent:resume', [started('run-4', 'waiting', '2026-12-02T00:00:00.000Z'), parked])).calls
    ).toEqual([[engine.resumeRun._tag, { ...to, id: 'run-3' }]]);
  });

  it('retries the parked run a command names', async () => {
    const parked = {
      ...started('run-3', 'waiting', '2026-12-01T00:00:00.000Z'),
      retried: true,
      waiting: { on: 'engine' },
    };
    expect((await read('/agent:resume:run-3', [parked])).calls).toEqual([
      [engine.resumeRun._tag, { ...to, id: 'run-3' }],
    ]);
  });

  it('resumes the parked run of the workflow a command names, and tells it the text a resume carries', async () => {
    const park = (id: string, at: string, workflow: string) => ({
      ...started(id, 'waiting', at, workflow),
      retried: true,
      waiting: { on: 'engine' },
    });
    const runs = [
      park('run-3', '2026-12-01T00:00:00.000Z', 'plan'),
      park('run-4', '2026-12-02T00:00:00.000Z', 'issue'),
    ];
    expect((await read('/agent:plan:resume', runs)).calls).toEqual([[engine.resumeRun._tag, { ...to, id: 'run-3' }]]);
    expect((await read('/agent:resume use v2', runs)).calls).toEqual([
      [engine.tellRun._tag, { ...to, id: 'run-4', text: 'use v2' }],
    ]);
  });

  it('refuses resume when no run is parked', async () => {
    expect(await refusing('/agent:resume')).toEqual(['no parked run to resume', []]);
  });

  it.each([
    ['/agent', { text: '/agent' }],
    ['/agent do it', { text: 'do it' }],
  ])('starts the comment workflow when no run is live: %s', async (body, input) => {
    const done = started('run-1', 'done', '2026-12-01T00:00:00.000Z', 'plan');
    expect((await read(body, [done])).calls).toEqual([
      [engine.startRun._tag, { instance: 'a', workflow: 'plan', subject: '7', ...input }],
    ]);
    expect((await read(body, [])).calls).toEqual([
      [engine.startRun._tag, { instance: 'a', workflow: 'issue', subject: '7', ...input }],
    ]);
  });

  it('prefers the work run over a newer router run', async () => {
    const runs = [
      started('run-1', 'waiting', '2026-12-01T00:00:00.000Z', 'issue'),
      started('run-2', 'running', '2026-12-02T00:00:00.000Z', 'triage'),
    ];
    expect((await read('/agent:stop', runs, { router: 'triage' })).calls[0]![1]).toMatchObject({ id: 'run-1' });
    expect((await read('/agent:stop', runs)).calls[0]![1]).toMatchObject({ id: 'run-2' });
    expect((await read('/agent:stop', runs.slice(1), { router: 'triage' })).calls[0]![1]).toMatchObject({
      id: 'run-2',
    });
  });

  it('refuses a name that is neither a verb nor a comment workflow', async () => {
    expect((await refusing('/agent:triage', []))[0]).toMatch(/^triage is not a verb/);
  });

  it('picks the newest live run, else the newest run', async () => {
    const runs = [
      started('run-2', 'done', '2026-12-03T00:00:00.000Z'),
      started('run-1', 'running', '2026-12-01T00:00:00.000Z'),
    ];
    expect((await read('/agent:stop', runs)).calls[0]![1]).toMatchObject({ id: 'run-1' });
    expect(
      (
        await read(
          '/agent:stop',
          runs.map(r => ({ ...r, status: 'done' }))
        )
      ).calls[0]![1]
    ).toMatchObject({
      id: 'run-2',
    });
  });

  it('routes a branch comment only to its owner even when another owner has a newer run', async () => {
    const runs = [
      {
        ...started('own', 'waiting', '2026-12-01T00:00:00.000Z', 'issue', 'feature'),
        subject: { plugin: 'folder', id: '8' },
      },
      {
        ...started('foreign', 'waiting', '2026-12-02T00:00:00.000Z', 'issue', 'feature'),
        subject: { plugin: 'github', id: '7' },
      },
    ];
    expect((await read('/agent:stop', runs, { branch: 'feature' })).calls).toEqual([
      [engine.stopRun._tag, { ...to, id: 'own', why: 'a human said stop' }],
    ]);
  });

  it('falls back to the owned subject when only a foreign run matches the branch', async () => {
    const runs = [
      started('own', 'waiting', '2026-12-01T00:00:00.000Z'),
      {
        ...started('foreign', 'waiting', '2026-12-02T00:00:00.000Z', 'issue', 'feature'),
        subject: { plugin: 'github', id: '7' },
      },
    ];
    expect((await read('/agent:stop', runs, { branch: 'feature' })).calls).toEqual([
      [engine.stopRun._tag, { ...to, id: 'own', why: 'a human said stop' }],
    ]);
  });

  it('does not select a branch run without a configured owner', async () => {
    const runs = [started('own', 'waiting', '2026-12-01T00:00:00.000Z', 'issue', 'feature')];
    expect(await refusing('/agent:stop', runs, { branch: 'feature', noTracker: true })).toEqual([
      'there is no run on 7',
      [],
    ]);
  });

  it.each([
    ['/agent', 'say what to tell the run after the command'],
    ['/agent:move sideways', 'move takes pass or back'],
  ])('refuses %s without calling the run', async (body, reason) => {
    expect(await refusing(body)).toEqual([reason, []]);
  });

  it.each(['/agent:stop:bogus', '/agent:cancel:now:really', '/agent:restart:triage:more', '/agent:move:x pass'])(
    'refuses a malformed command and calls nothing: %s',
    async body => {
      const [reason, calls] = await refusing(body);
      expect([typeof reason, calls]).toEqual(['string', []]);
    }
  );

  it.each([
    ['/agent:plan go', { plan: false }, 'plan is turned off here'],
    ['/agent:stop', { stop: false }, 'stop is turned off here'],
    ['/agent:stop', { stop: ['ann'] }, 'Only ann may use stop'],
  ])('refuses a command the settings turn off: %s', async (body, commands, reason) => {
    expect(await refusing(body, [], { commands, actor: 'bob' })).toEqual([reason, []]);
  });

  it('allows a command for a listed actor', async () => {
    const { calls } = await read('/agent:stop', undefined, { commands: { stop: ['ann'] }, actor: 'ann' });
    expect(calls).toHaveLength(1);
  });

  it('refuses a command on a subject with no run', async () => {
    expect(await refusing('/agent:stop', [])).toEqual(['there is no run on 7', []]);
  });

  it('still acts for the commenter and keys the call by the comment', async () => {
    const said = { actor: 'ann', comment: 'c9', at: '2026-12-02T00:00:00.000Z' };
    const by = { ...to, actor: 'ann', at: said.at, key: '7:c9' };
    expect((await read('/agent tell it', undefined, said)).calls).toEqual([
      [engine.tellRun._tag, { ...by, text: 'tell it', comment: 'c9' }],
    ]);
    expect((await read('/agent:stop', undefined, said)).calls).toEqual([
      [engine.stopRun._tag, { ...by, why: 'a human said stop' }],
    ]);
  });

  it('finds the run by the branch of a pull request, else by the subject', async () => {
    const runs = [
      started('run-1', 'waiting', '2026-12-01T00:00:00.000Z'),
      {
        ...started('run-8', 'waiting', '2026-12-01T00:00:00.000Z', 'issue', 'agentgraph/8'),
        subject: { plugin: 'folder', id: '8' },
      },
    ];
    expect((await read('/agent:stop', runs, { branch: 'agentgraph/8' })).calls[0]![1]).toMatchObject({ id: 'run-8' });
    expect((await read('/agent:stop', runs, { branch: 'other' })).calls[0]![1]).toMatchObject({ id: 'run-1' });
  });

  it('skips runs that started after the comment', async () => {
    const runs = [
      started('run-1', 'waiting', '2026-12-01T00:00:00.000Z'),
      started('run-2', 'waiting', '2026-12-03T00:00:00.000Z'),
    ];
    const { calls } = await read('/agent:stop', runs, { at: '2026-12-02T00:00:00.000Z' });
    expect(calls[0]![1]).toMatchObject({ id: 'run-1' });
  });

  it('answers an engine refusal with its reason, and leaves a busy refusal to the caller', async () => {
    expect(
      (await read('/agent:stop', undefined, { refuse: new Refused({ reason: 'Only ann may use stop.' }) })).result
    ).toEqual({
      refused: 'Only ann may use stop.',
    });
    await expect(
      read('/agent:stop', undefined, { refuse: new Refused({ reason: 'busy', busy: true }) })
    ).rejects.toMatchObject({
      failure: { busy: true },
    });
  });
});

describe('resumeRun', () => {
  const parkAt = (run: ReturnType<typeof services>['run']) =>
    run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(small.workflows.issue!, {
            id: 'run-7',
            subject: makeIssueSubject(7),
            started: '2026-10-16T00:00:01.000Z',
          }),
          definition: small.definition!,
          status: 'waiting',
          retried: true,
          waiting: { on: 'engine' },
        })
      )
    );
  const serve = async (where: ReturnType<typeof world>, run: ReturnType<typeof services>['run'], graph = small) => {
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
    return watching;
  };

  it('resumes a parked run once per key through the command queue, and refuses one that is not parked', async () => {
    const where = world();
    const { run } = services(where, []);
    await parkAt(run);
    const watching = await serve(where, run);
    const resume = { id: 'run-7', reply: 7, actor: 'ann', key: '7:c1' };
    await callAs('comments')(engine.resumeRun, resume);
    await run(syncIssue(small, { issue: 7, marked: true, fork: () => Effect.void }));
    const resumed = await run(Effect.flatMap(Store, s => s.get('run-7')));
    await parkAt(run);
    await callAs('comments')(engine.resumeRun, resume);
    await run(syncIssue(small, { issue: 7, marked: true, fork: () => Effect.void }));
    const replayed = await run(Effect.flatMap(Store, s => s.get('run-7')));
    await run(
      Effect.flatMap(Store, s => {
        const { retried: _retried, waiting: _waiting, ...rest } = replayed!;
        return s.put({ ...rest, status: 'running' });
      })
    );
    const again = await callAs('comments')(engine.resumeRun, { id: 'run-7' }).catch((e: Refused) => e.reason);
    await watching.stop();
    const answers = readTrace(where.data, 'run-7').filter(t => 'outcome' in t && t.outcome.kind === 'answer');
    expect([resumed?.status, resumed?.retried, answers.length, replayed?.retried, replayed?.waiting, again]).toEqual([
      'running',
      undefined,
      1,
      true,
      { on: 'engine' },
      'run run-7 is not parked by an engine error',
    ]);
  });

  it('checks the resume command setting against the person the plugin names', async () => {
    const where = world();
    const { run } = services(where, []);
    await parkAt(run);
    const watching = await serve(where, run, { ...small, commands: { resume: ['ann'] } });
    const refused = await callAs('comments')(engine.resumeRun, { id: 'run-7', reply: 7, actor: 'bob' }).catch(
      (e: Refused) => e.reason
    );
    await watching.stop();
    expect(refused).toBe('Only ann may use resume.');
  });

  it('still starts a run with the identity of the comment that asked', async () => {
    const where = world();
    const { run } = services(where, []);
    const watching = await serve(where, run);
    const at = '2026-10-16T00:00:05.000Z';
    const asked = { instance: 'a', workflow: 'issue', subject: '7', text: 'go', comment: 'c1', at };
    const sent = await callAs('comments')(engine.startRun, { ...asked, actor: 'ann' });
    await watching.stop();
    const started = await run(Effect.flatMap(Store, s => s.get(sent.id)));
    expect([started?.id, started?.replyTo]).toEqual([
      'issue-7-20261016000005000-034a00624882',
      [{ issue: 7, id: 'c1' }],
    ]);
  });
});

describe('the comments example on a backlog', () => {
  it('starts at the time of the start comment, so a later stop in the same read finds the run', async () => {
    const where = world();
    const { run } = services(where, []);
    where.human('/agent:stop', '2026-10-16T00:00:02.000Z');
    await takeStarts(where, run, graph);
    await run(syncIssue(graph, { issue: 7, marked: true, fork: () => Effect.void }));
    const runs = await run(Effect.flatMap(Store, s => s.list()));
    expect(runs.map(r => [r.id, r.started, r.status])).toEqual([
      ['issue-7-20261016000000000-034a00624882', '2026-10-16T00:00:00.000Z', 'stopped'],
    ]);
  });
});
