import { describe, expect, it } from 'vitest';
import { engine, type PluginRequest } from '../src/plugin.ts';
import { comments, ReadComment } from '../examples/plugins/comments.ts';

const started = (id: string, status: string, at: string, workflow = 'issue') => ({ id, status, started: at, workflow });
const instances = [
  { name: 'a', on: { issue: { issue_comment: {} }, plan: { issue_comment: {} }, triage: { issues: {} } } },
];

const read = async (
  body: string,
  runs = [started('run-1', 'waiting', '2026-12-01T00:00:00.000Z')],
  extra: { actor?: string; router?: string; commands?: Record<string, boolean | string[]> } = {}
) => {
  const calls: unknown[][] = [];
  const call = async (request: PluginRequest, input: unknown) => {
    calls.push([request._tag, input]);
    return request._tag === engine.listRuns._tag ? runs : request._tag === engine.readInstances._tag ? instances : {};
  };
  const hook = comments().handles![ReadComment._tag]!.hook;
  const result = await hook({ instance: 'a', subject: '7', body, ...extra }, { call } as never);
  return { result, calls: calls.filter(([tag]) => tag !== engine.listRuns._tag && tag !== engine.readInstances._tag) };
};

const to = { id: 'run-1', instance: 'a' };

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
    ['/agent:plan', {}],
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
    expect((await read('/agent:plan go', runs)).calls).toEqual([
      [engine.tellRun._tag, { id: 'run-1', instance: 'a', text: 'go' }],
    ]);
  });

  it('restarts the run of the workflow a command names at a step', async () => {
    const runs = [
      started('run-1', 'waiting', '2026-12-01T00:00:00.000Z', 'plan'),
      started('run-2', 'waiting', '2026-12-02T00:00:00.000Z', 'issue'),
    ];
    expect((await read('/agent:plan:restart:triage', runs)).calls).toEqual([
      [engine.restartRun._tag, { id: 'run-1', instance: 'a', step: 'triage' }],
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
    ).toEqual([[engine.tellRun._tag, { id: 'run-3', instance: 'a', text: 'retry' }]]);
  });

  it('retries the parked run a command names', async () => {
    const parked = {
      ...started('run-3', 'waiting', '2026-12-01T00:00:00.000Z'),
      retried: true,
      waiting: { on: 'engine' },
    };
    expect((await read('/agent:resume:run-3', [parked])).calls).toEqual([
      [engine.tellRun._tag, { id: 'run-3', instance: 'a', text: 'retry' }],
    ]);
  });

  it('refuses resume when no run is parked', async () => {
    await expect(read('/agent:resume')).rejects.toMatchObject({ failure: { _tag: 'Refused' } });
  });

  it.each([
    ['/agent', {}],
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
    await expect(read('/agent:triage', [])).rejects.toMatchObject({ failure: { _tag: 'Refused' } });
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

  it.each([
    ['/agent', 'say what to tell the run after the command'],
    ['/agent:move sideways', 'move takes pass or back'],
  ])('refuses %s without calling the run', async (body, reason) => {
    await expect(read(body)).rejects.toMatchObject({ failure: { _tag: 'Refused', reason } });
  });

  it.each(['/agent:stop:bogus', '/agent:cancel:now:really', '/agent:restart:triage:more', '/agent:move:x pass'])(
    'refuses a malformed command and calls nothing: %s',
    async body => {
      await expect(read(body)).rejects.toMatchObject({ failure: { _tag: 'Refused' } });
    }
  );

  it.each([
    ['/agent:plan go', { plan: false }, 'plan is turned off here'],
    ['/agent:stop', { stop: false }, 'stop is turned off here'],
    ['/agent:stop', { stop: ['ann'] }, 'Only ann may use stop'],
  ])('refuses a command the settings turn off: %s', async (body, commands, reason) => {
    await expect(read(body, [], { commands, actor: 'bob' })).rejects.toMatchObject({ failure: { reason } });
  });

  it('allows a command for a listed actor', async () => {
    const { calls } = await read('/agent:stop', undefined, { commands: { stop: ['ann'] }, actor: 'ann' });
    expect(calls).toHaveLength(1);
  });

  it('refuses a command on a subject with no run', async () => {
    await expect(read('/agent:stop', [])).rejects.toMatchObject({
      failure: { reason: 'there is no run on 7' },
    });
  });
});
