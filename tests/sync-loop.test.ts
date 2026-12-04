import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigProvider, Deferred, Effect, Layer, Redacted, Stream } from 'effect';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { syncIssue } from '../src/run/sync.ts';
import { scanInbox, scanIssuesAndRunningRuns } from '../src/run/scan.ts';
import { appendInboxEvents, readInbox } from '../src/run/inbox.ts';
import { makeDrivePool } from '../src/run/pool.ts';
import { readEngineEnv, readEnvFile, start as main, findTemporaryPaths } from '../src/main.ts';
import { type Event, readIssueNumber } from '../src/event.ts';
import { removeRunLink } from '../src/plugins/posts.ts';
import type { Proposal } from '../src/proposal.ts';
import { settings, type Settings } from '../src/services.ts';
import { Session } from '../src/session.ts';
import { fileStore, Store } from '../src/store.ts';
import { begin } from '../src/workflow.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { replaySession } from './doubles/session.ts';
import { readSubject, Subjects, WriteSubject } from '../src/subjects.ts';
import {
  harnesses,
  loadShippedGraph,
  makeTestGraph,
  reply,
  start,
  wrote,
  readTestSetup,
  spySubjects,
  wrapRequest,
} from './fixtures.ts';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { findStatus, git, issuePath, writeIssueAt, makeIssueSubject } from './kit.ts';
import { readRunLabels, writeRunLabels } from '../src/labels.ts';
import {
  graph,
  w,
  removeAfter,
  world,
  push,
  pull,
  services,
  reactions,
  fresh,
  say,
  comment,
  closing,
  makeTestEvent,
  syncWithIntake,
  takeIntake,
  readTrace,
} from './world.ts';

import { small, issue, merging, waiting } from './tick-fixtures.ts';
import { type Run, StoreError } from '../src/types.ts';
const card = (project: string, name: string, trusted: boolean): Event =>
  makeTestEvent({
    issue: 7,
    kind: 'field',
    actor: project.split('/')[0]!,
    trusted,
    at: '2026-10-16T00:00:05.000Z',
    field: { project, field: 'Status', value: name },
  });

describe('syncIssue', () => {
  it.each([
    ['a card moved on a trusted board', {}, card('acme/1', 'Agent Ready', true), ['board']],
    ['a card on an outside board', {}, card('mallory/2', 'Agent Ready', false), []],
    [
      'a card the tracker trusted on the named outside board',
      { project: 'ops/2' },
      card('ops/2', 'Agent Ready', true),
      ['board'],
    ],
    ['a card on another board than the named one', { project: 'acme/1' }, card('acme/3', 'Agent Ready', true), []],
    ['a card in another column', {}, card('acme/1', 'Todo', true), []],
    [
      'another field with the column name',
      {},
      { ...card('acme/1', 'Agent Ready', true), field: { project: 'acme/1', field: 'Priority', value: 'Agent Ready' } },
      [],
    ],
  ])('starts a column workflow on %s', async (_, project, moved, started) => {
    const where = world();
    const board = { ...small.workflows.issue!, name: 'board', on: { issues: { column: 'Agent Ready', ...project } } };
    say(where, moved);
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Which greeting?' })]]);
    await syncWithIntake(where, run, { ...small, workflows: { board } }, { issue: 7 });
    const runs = await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })));
    expect(runs.map(r => r.workflow)).toEqual(started);
  });

  it('starts a column workflow from a card the tracker trusted and still drains it from the inbox', async () => {
    const where = world();
    const board = {
      ...small.workflows.issue!,
      name: 'board',
      on: { issues: { column: 'Agent Ready', project: 'ops/2' } },
    };
    const moved = card('ops/2', 'Agent Ready', true);
    say(where, moved);
    await Effect.runPromise(appendInboxEvents(where.data, [moved]));
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Which greeting?' })]]);
    await takeIntake(where, run, { ...small, workflows: { board } });
    await run(scanInbox({ ...small, workflows: { board } }, where.data, undefined, new Map()));
    const runs = await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })));
    expect([runs.map(r => r.workflow), readInbox(where.data).pending]).toEqual([['board'], []]);
  });

  it('holds a new run until its 👀 is saved, so a worker racing the reaction cannot stop it', async () => {
    const where = world();
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Continue?' })]]);
    const stopped: string[] = [];
    const racing = Effect.map(Effect.all([Subjects, Store]), ([s, store]) =>
      wrapRequest(WriteSubject, (payload, _, send) =>
        Effect.andThen(
          payload.proposal.kind === 'react'
            ? Effect.flatMap(store.list({ subject: makeIssueSubject(7) }), rs =>
                Effect.forEach(rs, r =>
                  Effect.gen(function* () {
                    yield* store.lock(r.id);
                    stopped.push(r.id);
                    yield* store.put({ ...r, status: 'stopped' });
                  }).pipe(Effect.scoped, Effect.ignore)
                )
              ).pipe(Effect.orDie)
            : Effect.void,
          send
        )
      )(s)
    );
    const [asked] = await run(syncIssue(small, { issue: 7 }).pipe(Effect.provideServiceEffect(Subjects, racing)));
    expect([stopped, asked!.status, reactions(where.data, asked!.id)]).toEqual([[], 'waiting', [true]]);
  });

  it('finishes the start of a run that begins waiting on the next tick when its first status write fails', async () => {
    const where = world();
    const { run } = services(where, []);
    const hold = {
      ...small,
      workflows: {
        issue: {
          ...small.workflows.issue!,
          steps: [{ name: 'approve', does: { wait: 'human' as const }, checks: [], tries: 1 }],
        },
      },
    };
    let failures = 1;
    const flaky = Effect.map(Store, s => ({
      ...s,
      get: (id: string) =>
        failures-- > 0 ? Effect.fail(new StoreError({ path: id, cause: new Error('busy') })) : s.get(id),
    }));
    await expect(run(syncIssue(hold, { issue: 7 }).pipe(Effect.provideServiceEffect(Store, flaky)))).rejects.toThrow(
      'busy'
    );
    expect(findStatus(where.tracker, 7)).toBe('');
    await run(syncIssue(hold, { issue: 7 }));
    await run(syncIssue(hold, { issue: 7 }));
    const [saved] = await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })));
    expect([saved!.status, saved!.statusUnsynced, findStatus(where.tracker, 7)]).toEqual([
      'waiting',
      undefined,
      'needs-answer',
    ]);
  });

  it('puts the label on an issue a column started, and starts once', async () => {
    const where = world();
    const issue = { ...small.workflows.issue!, on: { issues: { label: 'agent:ready', column: 'Agent Ready' } } };
    say(where, card('acme/1', 'Agent Ready', true));
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Which greeting?' })]]);
    const graph = { ...small, workflows: { issue } };
    await syncWithIntake(where, run, graph, { issue: 7 });
    await syncWithIntake(where, run, graph, { issue: 7 });
    const runs = await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })));
    const labels = (await run(readSubject(7))).labels;
    const lines = readTrace(where.data, runs[0]!.id).flatMap(t => ('plugin' in t ? [[t.plugin, t.data]] : []));
    expect([runs.map(r => r.workflow), labels.filter(l => l === 'agent:ready'), lines]).toEqual([
      ['issue'],
      ['agent:ready'],
      [
        ['folder', { kind: 'react' }],
        ['folder', { kind: 'label', add: ['agent:ready'] }],
      ],
    ]);
  });

  it('traces the reaction on an issue a label started', async () => {
    const where = world();
    const issue = { ...small.workflows.issue!, on: { issues: { label: 'agent:ready' } } };
    const labelled = { issue: 7, kind: 'label', label: 'agent:ready', actor: 'morgan', trusted: true } as const;
    say(where, makeTestEvent({ ...labelled, at: '2026-10-16T00:00:05.000Z' }));
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Which greeting?' })]]);
    await syncWithIntake(where, run, { ...small, workflows: { issue } }, { issue: 7 });
    const [started] = await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })));
    const lines = readTrace(where.data, started!.id).flatMap(t => ('plugin' in t ? [[t.plugin, t.data]] : []));
    expect(lines).toEqual([['folder', { kind: 'react' }]]);
  });

  it('answers a waiting run started by a label on a command, without starting the command workflow', async () => {
    const where = world();
    const triage = { ...merging.workflows.issue, name: 'triage', on: { issues: { label: 'triage' } } };
    const both = { ...merging, workflows: { ...merging.workflows, triage } };
    say(where, comment(7, 'morgan', true, '/agent the second one', '2026-10-16T00:00:05.000Z'));
    const { specs, run } = services(where, [
      [start('a'), wrote('hello.txt', 'hello\n'), reply({ kind: 'comment', body: 'Thanks.' })],
    ]);
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(triage, { id: 'triage-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
          status: 'waiting',
          reason: 'Which one?',
        })
      )
    );
    const touched = await run(syncIssue(both, { issue: 7 }));
    expect(touched.map(r => r.id)).toEqual(['triage-7']);
    expect(
      (await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })))).map(r => r.workflow)
    ).toEqual(['triage']);
    expect(specs.map(s => s.prompt).join('\n')).toContain('the second one');
  });

  it('answers the question of an agent step with a plain reply when no syntax is loaded', async () => {
    const where = world();
    const triage = { ...merging.workflows.issue, name: 'triage', on: { issues: { label: 'triage' } } };
    const plain = {
      ...merging,
      workflows: { ...merging.workflows, triage },
      registry: { ...merging.registry, syntaxes: [] },
    };
    say(where, comment(7, 'morgan', true, 'the second one', '2026-10-16T00:00:05.000Z'));
    const { specs, run } = services(where, [
      [start('a'), wrote('hello.txt', 'hello\n'), reply({ kind: 'comment', body: 'Thanks.' })],
    ]);
    await run(
      Effect.flatMap(Store, s =>
        s.put({
          ...begin(triage, { id: 'triage-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
          status: 'waiting',
          reason: 'Which one?',
        })
      )
    );
    await run(syncIssue(plain, { issue: 7 }));
    expect(specs[0]?.prompt).toContain('the second one');
  });

  it('takes a burst on a waiting run as one answer, and a label starts nothing while another run holds the issue', async () => {
    const where = world();
    const triage = { ...merging.workflows.issue, name: 'triage', on: { issues: { label: 'triage' } } };
    const fix = { ...merging.workflows.issue, name: 'fix', on: { issues: { label: 'fix' } } };
    const all = { ...merging, workflows: { ...merging.workflows, triage, fix } };
    say(where, comment(7, 'morgan', true, '/agent the second one', '2026-10-16T00:00:05.000Z'));
    say(where, comment(7, 'ana', true, '/agent and keep it short', '2026-10-16T00:00:06.000Z'));
    say(where, { issue: 7, kind: 'label', actor: 'ana', trusted: true, at: '2026-10-16T00:00:07.000Z', label: 'fix' });
    const { specs, run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Short how?' })]]);
    const asked = {
      ...begin(triage, { id: 'triage-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
    };
    await run(Effect.flatMap(Store, s => s.put({ ...asked, status: 'waiting', reason: 'Which one?' })));
    await run(syncIssue(all, { issue: 7 }));
    expect(
      (await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(7) })))).map(r => r.workflow)
    ).toEqual(['triage']);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('the second one\n\nand keep it short');
  });

  it('never starts again on what a run took in', async () => {
    const where = world();
    const { specs, run } = services(where, [[start('a'), wrote('hello.txt', 'hello\n'), reply(push, pull)]]);
    const said = new Date().toISOString();
    where.human('/agent hello', said);
    const [done] = await run(syncIssue(small));
    expect(done!.eventCursor).toBe(said);
    expect(await run(syncIssue(small))).toEqual([]);
    expect(specs).toHaveLength(1);
  });

  it('answers a question at merge from a fork of the work session, under its thread, and keeps waiting', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    const at = '2026-10-16T00:00:05.000Z';
    const asked = 'so the greeting was already documented in the README?';
    say(where, {
      ...comment(8, 'morgan', true, `/agent ${asked}`, at),
      comment: { id: 'r1', author: 'morgan', body: `/agent ${asked}`, at, path: 'hello.txt', line: 1 },
    });
    const { specs, run } = services(where, [
      [
        start('f'),
        { type: 'usage', input: 4, output: 2, usd: 0.5 },
        reply({ kind: 'comment', body: 'No, README.md only says demo.' }),
      ],
    ]);
    const touched = await run(Effect.andThen(waiting(where), syncIssue(merging, { issue: 7 })));
    expect(touched).toMatchObject([{ id: 'run-7', step: 'merge', status: 'waiting' }]);
    expect(touched[0]!.sessions).toEqual({ implement: { id: 'a', home: '/homes/a' } });
    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({ resume: { id: 'a', home: '/homes/a' }, fork: true });
    expect(specs[0]!.prompt).toContain(asked);
    const pr = (await run(readSubject(8))).events.flatMap(m => m.comment ?? []);
    expect(pr.filter(c => c.author === 'agentgraph[bot]').map(c => [c.body, c.under])).toEqual([
      ['No, README.md only says demo.', 'r1'],
    ]);
    expect(git(where.origin, 'rev-parse', 'agentgraph/7')).toBe(git(where.origin, 'rev-parse', 'main'));
  });

  it('answers a burst of review comments once, under the thread the reply names, and holds none of them once answered', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    const line = (id: string, body: string, at: string): Event => ({
      ...comment(8, 'morgan', true, body, at),
      comment: { id, author: 'morgan', body, at, path: 'hello.txt', line: 1 },
    });
    say(where, line('r1', '/agent why hello?', '2026-10-16T00:00:05.000Z'));
    say(where, line('r2', '/agent and CHAT.md?', '2026-10-16T00:00:06.000Z'));
    const { run } = services(where, [
      [start('f'), reply({ kind: 'comment', body: 'Both asked for.', under: '8:2026-10-16T00:00:06.000Z' })],
    ]);
    const [answered] = await run(Effect.andThen(waiting(where), syncIssue(merging, { issue: 7 })));
    const pr = (await run(readSubject(8))).events.flatMap(m => m.comment ?? []);
    expect(pr.filter(c => c.author === 'agentgraph[bot]').map(c => [c.body, c.under])).toEqual([
      ['Both asked for.', 'r2'],
    ]);
    expect(answered!.replyTo).toEqual([{ issue: 8 }]);
  });

  it('replies to a plain comment on a thread with a finished run, not to one for someone else or on another thread', async () => {
    const where = world();
    writeIssueAt(
      issuePath(where.tracker, 9),
      '---\ntitle: Other\nstate: open\nauthor: morgan\nlabels: []\n---\n\nOther.\n'
    );
    say(where, comment(9, 'morgan', true, 'where is the PR?', '2026-10-16T00:00:02.000Z'));
    say(where, comment(7, 'morgan', true, '@alice can you look?', '2026-10-16T00:00:03.000Z'));
    say(where, comment(7, 'mallory', false, 'where is the PR?', '2026-10-16T00:00:04.000Z'));
    const { specs, run } = services(where, [[start('a'), reply({ kind: 'comment', body: 'No PR yet.' })]]);
    const done = {
      ...begin(issue, { id: 'issue-7-done', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
    };
    await run(Effect.flatMap(Store, s => s.put({ ...done, status: 'done' })));
    const twice = {
      ...small,
      workflows: { issue: { ...issue, steps: [...issue.steps, { ...issue.steps[0]!, name: 'again' }] } },
    };
    expect(await run(syncIssue(twice))).toEqual([]);
    where.human('/agent where is the PR?', '2026-10-16T00:00:05.000Z');
    const touched = await run(syncIssue(twice));
    expect(touched.map(r => [r.id, r.status, r.replyTo])).toEqual([
      ['issue-7-20261016000005000', 'done', [{ issue: 7 }]],
    ]);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('@morgan: /agent where is the PR?');
    expect(specs[0]!.prompt).toContain('When it does not ask for work, answer it with comment proposals only');
    expect(readFileSync(issuePath(where.tracker, 7, 'events.jsonl'), 'utf8')).toContain('No PR yet.');
  });

  it('ends a run a comment started without writing when the agent proposes nothing', async () => {
    const where = world();
    const { specs, run } = services(where, [[start('a'), reply()]]);
    const done = {
      ...begin(issue, { id: 'issue-7-done', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
    };
    await run(Effect.flatMap(Store, s => s.put({ ...done, status: 'done' })));
    const twice = {
      ...small,
      workflows: { issue: { ...issue, steps: [...issue.steps, { ...issue.steps[0]!, name: 'again' }] } },
    };
    where.human('/agent where is the PR?', '2026-10-16T00:00:05.000Z');
    const touched = await run(syncIssue(twice));
    expect(touched.map(r => [r.id, r.status])).toEqual([['issue-7-20261016000005000', 'done']]);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.prompt).toContain('When a later reply already settles it, propose nothing');
  });

  it('ignores mentions from untrusted people and its own comments, and stops when the issue is closed', async () => {
    const where = world();
    say(where, comment(8, 'mallory', false, '/agent undo everything', '2026-10-16T00:00:05.000Z'));
    say(where, comment(8, 'agentgraph[bot]', false, '/agent undo everything', '2026-10-16T00:00:06.000Z'));
    const { specs, run } = services(where, []);
    expect(await run(Effect.andThen(waiting(where), syncIssue(merging, { issue: 7 })))).toEqual([]);
    say(where, closing(7, '2026-10-16T00:00:07.000Z'));
    const stopped = await run(syncIssue(merging, { issue: 7 }));
    expect(stopped.map(r => [r.id, r.status, r.reason])).toEqual([['run-7', 'stopped', 'closed']]);
    expect(specs).toHaveLength(0);
  });

  it('restarts a finished run at the step a command names, keeping its answers', async () => {
    const where = world();
    const answers = [{ question: 'Hello or hi?', answer: 'hello' }];
    const { specs, run } = services(where, [[start('i'), reply({ kind: 'ask', question: 'Which file?' })]]);
    await run(Effect.flatMap(Store, s => s.put({ ...fresh(), status: 'stopped', answers })));
    where.human('/agent:restart:implement', '2026-10-16T00:01:00.000Z');
    const touched = await run(syncIssue(graph));
    expect(touched.map(r => [r.id, r.step, r.status, r.answers])).toEqual([
      ['issue-7-20261016000100000', 'implement', 'waiting', answers],
    ]);
    expect(specs.map(s => s.agent)).toEqual(['implementor']);
  });

  it('restarts at a step with what the earlier steps reported', async () => {
    const where = world();
    const { specs, run } = services(where, [[start('i'), reply({ kind: 'ask', question: 'Which file?' })]]);
    await run(
      Effect.flatMap(Store, s => s.put({ ...fresh(), status: 'stopped', reported: { triage: 'Edit hello.txt' } }))
    );
    where.human('/agent:restart:implement', '2026-10-16T00:01:00.000Z');
    const reading = { ...w, steps: w.steps.map(s => (s.name === 'implement' ? { ...s, reads: ['triage'] } : s)) };
    await run(syncIssue({ ...graph, workflows: { issue: reading } }));
    expect(specs[0]!.prompt).toContain('## What the triage step reported\n\nEdit hello.txt');
  });

  it('restarts a waiting run from the first step: the old run stops and a new one begins', async () => {
    const where = world();
    const answers = [{ question: 'Hello or hi?', answer: 'hello' }];
    const { run } = services(where, [[start('t'), reply({ kind: 'ask', question: 'Which file?' })]]);
    await run(
      Effect.flatMap(Store, s =>
        s.put({ ...fresh(), step: 'implement', status: 'waiting', reason: 'Hello or hi?', answers })
      )
    );
    where.human('/agent:restart', '2026-10-16T00:01:00.000Z');
    await run(syncIssue(graph));
    const stored = await run(Effect.flatMap(Store, s => s.list()));
    expect(stored.map(r => [r.id, r.step, r.status, r.reason]).sort()).toEqual([
      ['issue-7-20261016000100000', 'triage', 'waiting', 'Which file?'],
      ['run-7', 'implement', 'stopped', 'a human restarted it'],
    ]);
    expect(stored.find(r => r.id !== 'run-7')!.answers).toEqual(answers);
  });

  it('answers a refused or unknown command once on the issue, also from ticks at once, and changes nothing', async () => {
    const where = world();
    const { specs, run } = services(where, []);
    const asked = { ...fresh(), step: 'implement', status: 'waiting' as const, reason: 'Hello or hi?' };
    await run(Effect.flatMap(Store, s => s.put(asked)));
    const kept = { ...graph, commands: { restart: ['ana'], cancel: false } };
    say(where, comment(7, 'morgan', true, '/agent:restart', '2026-10-16T00:01:00.000Z'));
    say(where, comment(7, 'morgan', true, '/agent:cancel', '2026-10-16T00:01:01.000Z'));
    say(where, comment(7, 'morgan', true, '/agent:bogus', '2026-10-16T00:01:02.000Z'));
    say(where, comment(7, 'morgan', true, '/agent:wait', '2026-10-16T00:01:02.500Z'));
    say(where, comment(7, 'morgan', true, '/agent:restart:nope', '2026-10-16T00:01:03.000Z'));
    say(where, comment(7, 'mallory', false, '/agent:restart', '2026-10-16T00:01:04.000Z'));
    await run(Effect.all([syncIssue(kept), syncIssue(kept)], { concurrency: 'unbounded' }));
    await run(syncIssue(kept));
    const stored = await run(Effect.flatMap(Store, s => s.list()));
    expect(stored.map(r => [r.id, r.status, r.reason])).toEqual([['run-7', 'waiting', 'Hello or hi?']]);
    expect(specs).toHaveLength(0);
    const replies = readFileSync(issuePath(where.tracker, 7, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter(line => line.includes('agentgraph[bot]') && line.includes('"kind":"comment"'))
      .map(line => removeRunLink((JSON.parse(line) as Event).comment!.body));
    expect(replies).toEqual([
      'Only ana may use restart.',
      'cancel is turned off here.',
      'bogus is not a verb. Use start, answer, stop, cancel, restart, resume or a workflow name.',
      'wait is not a verb. Use start, answer, stop, cancel, restart, resume or a workflow name.',
      'issue has no step nope. Its steps are triage, implement, review, merge.',
    ]);
  });

  it('starts one replacement for two restarts said before the same tick', async () => {
    const where = world();
    const asked = [start('t'), reply({ kind: 'ask', question: 'Which file?' })];
    const { run } = services(where, [asked, asked]);
    await run(Effect.flatMap(Store, s => s.put({ ...fresh(), step: 'implement', status: 'waiting', reason: 'Hi?' })));
    say(where, comment(7, 'morgan', true, '/agent:restart', '2026-10-16T00:01:00.000Z'));
    say(where, comment(7, 'morgan', true, '/agent:restart', '2026-10-16T00:01:01.000Z'));
    await run(syncIssue(graph));
    const stored = await run(Effect.flatMap(Store, s => s.list()));
    expect(stored.map(r => [r.id === 'run-7' ? r.id : r.workflow, r.status]).toSorted()).toEqual([
      ['issue', 'waiting'],
      ['run-7', 'stopped'],
    ]);
  });

  it('restarts for a login a restart is kept to', async () => {
    const where = world();
    const { run } = services(where, [[start('t'), reply({ kind: 'ask', question: 'Which file?' })]]);
    await run(Effect.flatMap(Store, s => s.put({ ...fresh(), status: 'stopped' })));
    say(where, comment(7, 'ana', true, '/agent:restart:implement', '2026-10-16T00:01:00.000Z'));
    const touched = await run(syncIssue({ ...graph, commands: { restart: ['ana'] } }));
    expect(touched.map(r => [r.step, r.status])).toEqual([['implement', 'waiting']]);
  });

  it('ends a run waiting at merge done when its pull request is merged and its issue closed with it', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    const at = '2026-10-16T00:00:05.000Z';
    for (const n of [7, 8]) {
      const file = issuePath(where.tracker, n);
      writeFileSync(file, readFileSync(file, 'utf8').replace('state: open', `state: ${n === 7 ? 'closed' : 'merged'}`));
    }
    say(where, { issue: 7, kind: 'closed', actor: 'morgan', trusted: true, at });
    say(where, { issue: 8, kind: 'merged', actor: 'morgan', trusted: true, at });
    const swept = await run(scanIssuesAndRunningRuns(merging));
    expect(swept.map(r => [r.id, r.step, r.status])).toEqual([['run-7', 'merge', 'done']]);
  });
});

describe('start with one issue', () => {
  it('reads the App env file, loads the graph, drives the issue to the merge wait, then reenters on the merge', async () => {
    const where = world();
    const key = join(where.root, 'app.pem');
    writeFileSync(key, 'PEM');
    writeFileSync(
      join(where.root, 'app.env'),
      `AGENTGRAPH_APP_ID=42\nAGENTGRAPH_APP_SLUG=stx-agentgraph\nAGENTGRAPH_APP_KEY_FILE="${key}"\nAGENTGRAPH_INSTALLATION_ID=7\n`
    );
    const sandbox = join(import.meta.dirname, '..', 'examples', 'sandbox');
    const env = {
      AGENTGRAPH_APP_ENV: join(where.root, 'app.env'),
      AGENTGRAPH_REPO: 'acme/sandbox',
      AGENTGRAPH_PROXY_KEYS: 'implementor=k1,reviewer=k2',
      AGENTGRAPH_DIR: sandbox,
    };
    vi.stubEnv('AGENTGRAPH_CONFIG', join(import.meta.dirname, '..', 'agentgraph.config.ts'));
    onTestFinished(() => void vi.unstubAllEnvs());
    const seen: Settings[] = [];
    const fix: Proposal = { ...push, message: 'feat: add hello' };
    const turns = [
      [start('i'), wrote('hello.txt', 'TODO\n'), reply(fix, pull)],
      [start('i'), wrote('hello.txt', 'hello\n'), reply(fix, pull)],
      [start('r'), reply({ kind: 'comment', body: 'Looks right.' })],
    ];
    const doubles = (s: Settings) => {
      seen.push(s);
      return Layer.mergeAll(
        makeFolderLayer(where.tracker),
        fileStore(s.data),
        hostSandbox(where.origin),
        replaySession(turns)
      );
    };
    const one = {
      graph: sandbox,
      issue: 7,
      data: where.data,
      meta: { bench: { case: 'greeting' } },
      labels: { case: 'greeting', arm: 'v2' },
    };
    writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
    say(where, {
      issue: 7,
      kind: 'label',
      label: 'agent:ready',
      actor: 'morgan',
      trusted: true,
      at: new Date().toISOString(),
    });
    const parked = await main({ ...one, setup: await readTestSetup(env) }, doubles);
    expect(parked.map(r => [r.step, r.status, r.tries])).toEqual([['merge', 'waiting', 0]]);
    expect(parked[0]!.meta).toEqual({
      ...one.meta,
      eyes: { reactions: [{ issue: 7 }] },
      limits: { minutes: { value: 20 }, usdPerRun: { value: 2 } },
    });
    const started = readRunLabels(where.data, parked[0]!.id);
    await Effect.runPromise(writeRunLabels(where.data, parked[0]!.id, { arm: null, note: 'flaky' }));
    expect(seen[0]).toMatchObject({ repo: 'acme/sandbox', data: where.data, tracker: 'github' });
    expect(seen[0]!.pluginEnv.AGENTGRAPH_APP_KEY).toBe('PEM');
    expect(Redacted.value(seen[0]!.proxy.keys)).toBe('implementor=k1,reviewer=k2');
    expect(git(where.origin, 'show', 'agentgraph/7:hello.txt')).toBe('hello');

    const later = new Date(Date.now() + 1000).toISOString();
    say(where, { issue: 7, kind: 'merged', actor: 'morgan', trusted: true, at: later });
    const done = await main({ ...one, setup: await readTestSetup(env) }, doubles);
    expect(done.map(r => [r.id, r.status])).toEqual([[parked[0]!.id, 'done']]);
    expect([started, readRunLabels(where.data, parked[0]!.id)]).toEqual([
      one.labels,
      { case: 'greeting', note: 'flaky' },
    ]);
  });
});

describe('the loop', () => {
  it('replays events delivered before a crash, drives their issue once and takes a second delivery as nothing', async () => {
    const where = world();
    const sandbox = join(import.meta.dirname, '..', 'examples', 'sandbox');
    const env = { AGENTGRAPH_REPO: 'acme/sandbox', AGENTGRAPH_PROXY_KEYS: '*=k', AGENTGRAPH_DIR: sandbox };
    const doubles = (s: Settings) =>
      Layer.mergeAll(makeFolderLayer(where.tracker), fileStore(s.data), hostSandbox(where.origin), replaySession([]));
    const at = new Date().toISOString();
    writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
    const event = makeTestEvent({ issue: 7, kind: 'label', label: 'triage', actor: 'morgan', trusted: true, at });
    say(where, event);
    await Effect.runPromise(appendInboxEvents(where.data, [event]));
    await takeIntake(where, services(where, []).run, await Effect.runPromise(loadShippedGraph(sandbox, harnesses)));
    const drives = makeDrivePool();
    try {
      const polled = await main(
        { graph: sandbox, issue: 'all', data: where.data, pool: drives, poll: true, setup: await readTestSetup(env) },
        doubles
      );
      expect([polled, readInbox(where.data).pending.length]).toEqual([[], 0]);
      await vi.waitFor(async () => {
        const runs = await Effect.runPromise(
          Effect.flatMap(Store, s => s.list()).pipe(Effect.provide(fileStore(where.data)))
        );
        expect(runs.map(r => [readIssueNumber(r.subject), r.workflow])).toEqual([[7, 'triage']]);
      });
      expect(await Effect.runPromise(appendInboxEvents(where.data, [event]))).toEqual({
        added: 0,
        dropped: 0,
        pending: false,
      });
    } finally {
      await drives.stop();
    }
  });
});

describe('temporary', () => {
  it('names a data dir under a temp dir, by its own path or through a link, and its mirror', () => {
    const home = mkdtempSync(join(homedir(), '.agentgraph-test-'));
    removeAfter(home);
    const linked = join(home, 'data');
    symlinkSync('/tmp', linked);
    expect(findTemporaryPaths('/tmp/agentgraph-data')).toEqual([
      '/tmp/agentgraph-data',
      '/tmp/agentgraph-data/mirror.git',
    ]);
    expect(findTemporaryPaths(linked)).toEqual([linked, join(linked, 'mirror.git')]);
    expect(findTemporaryPaths('/srv/agentgraph')).toEqual([]);
  });
});

describe('readEngineEnv', () => {
  const file = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'agentgraph-env-'));
    removeAfter(dir);
    writeFileSync(join(dir, 'key.pem'), 'PEM');
    writeFileSync(join(dir, 'keys'), 'implementor=k1');
    writeFileSync(join(dir, 'app.env'), text.replaceAll('$DIR', dir));
    return { dir, env: join(dir, 'app.env') };
  };
  const withShell = async <A>(vars: Record<string, string>, read: () => Promise<A>) => {
    Object.assign(process.env, vars);
    try {
      return await read();
    } finally {
      for (const name of Object.keys(vars)) delete process.env[name];
    }
  };

  it('reads quotes, comments, export and the key file the App env file names, from the shell or an instance', async () => {
    const { env } = file(
      '# app\nexport AGENTGRAPH_APP_ID=42\nAGENTGRAPH_REPO="o/r" # inline\nAGENTGRAPH_APP_KEY_FILE=\'$DIR/key.pem\'\n'
    );
    const expected = { AGENTGRAPH_APP_ID: '42', AGENTGRAPH_REPO: 'o/r', AGENTGRAPH_APP_KEY: 'PEM' };
    expect(await withShell({ AGENTGRAPH_APP_ENV: env }, () => readEngineEnv([process.env]))).toMatchObject(expected);
    expect(await withShell({}, () => readEngineEnv([{ AGENTGRAPH_APP_ENV: env }]))).toMatchObject(expected);
  });

  it('reads a NAME_FILE the shell or the defaults set, and only for secret settings and session variables', async () => {
    const { dir } = file('');
    const shell = {
      AGENTGRAPH_APP_KEY_FILE: join(dir, 'key.pem'),
      AGENTGRAPH_REPO_FILE: join(dir, 'key.pem'),
      AGENTGRAPH_SESSION_ENV: 'CLAUDE_CODE_OAUTH_TOKEN',
      CLAUDE_CODE_OAUTH_TOKEN_FILE: join(dir, 'keys'),
    };
    const env = await withShell(shell, () =>
      readEngineEnv([{ AGENTGRAPH_PROXY_KEYS_FILE: join(dir, 'keys') }, process.env])
    );
    expect(env).toMatchObject({
      AGENTGRAPH_APP_KEY: 'PEM',
      AGENTGRAPH_PROXY_KEYS: 'implementor=k1',
      CLAUDE_CODE_OAUTH_TOKEN: 'implementor=k1',
    });
    expect(env.AGENTGRAPH_REPO).toBeUndefined();
  });

  it('lets the App env file beat the shell and the shell beat the defaults, each with its own NAME_FILE', async () => {
    const { dir, env } = file('AGENTGRAPH_PROXY_URL=from-app\n');
    const shell = { AGENTGRAPH_APP_ENV: env, AGENTGRAPH_PROXY_URL: 'from-shell', AGENTGRAPH_PROXY_KEYS: 'from-shell' };
    const defaults = {
      AGENTGRAPH_PROXY_URL: 'from-defaults',
      AGENTGRAPH_PROXY_KEYS_FILE: join(dir, 'keys'),
      AGENTGRAPH_EVERY: '9',
    };
    expect(await withShell(shell, () => readEngineEnv([defaults, process.env]))).toMatchObject({
      AGENTGRAPH_PROXY_URL: 'from-app',
      AGENTGRAPH_PROXY_KEYS: 'from-shell',
      AGENTGRAPH_EVERY: '9',
    });
  });

  it('reads the key from a one-shot pipe', async () => {
    const { dir } = file('');
    const pipe = join(dir, 'pipe');
    execFileSync('mkfifo', [pipe]);
    const writer = spawn(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(pipe)}, 'PEM')`]);
    expect(
      (await withShell({ AGENTGRAPH_APP_KEY_FILE: pipe }, () => readEngineEnv([process.env]))).AGENTGRAPH_APP_KEY
    ).toBe('PEM');
    writer.kill();
  });

  it('reads only the key file of the source that wins', async () => {
    const env = await withShell({ AGENTGRAPH_APP_KEY: 'from-shell' }, () =>
      readEngineEnv([{ AGENTGRAPH_APP_KEY_FILE: '/nonexistent/key.pem' }, process.env])
    );
    expect(env.AGENTGRAPH_APP_KEY).toBe('from-shell');
  });

  it('reads a scoped instance env file without changing the process and lets it override the shell', async () => {
    const { env } = file('AGENTGRAPH_REPO=instance/repository\nAGENTGRAPH_IMAGE=instance:image\n');
    const before = process.env.AGENTGRAPH_IMAGE;
    expect(
      await withShell({ AGENTGRAPH_REPO: 'command/repository' }, async () =>
        readEngineEnv([process.env, await readEnvFile(env)])
      )
    ).toMatchObject({ AGENTGRAPH_REPO: 'instance/repository', AGENTGRAPH_IMAGE: 'instance:image' });
    expect(process.env.AGENTGRAPH_IMAGE).toBe(before);
  });

  it('leaves a missing required setting to fail by name', async () => {
    const { env } = file('AGENTGRAPH_APP_ID=42\nAGENTGRAPH_APP_KEY_FILE=$DIR/key.pem\n');
    const { AGENTGRAPH_REPO: _, ...vars } = await withShell({ AGENTGRAPH_APP_ENV: env }, () =>
      readEngineEnv([process.env])
    );
    const read = Effect.provideService(settings, ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: vars }));
    await expect(Effect.runPromise(read)).rejects.toThrow(/AGENTGRAPH_REPO/);
  });
});

describe('scanIssuesAndRunningRuns', () => {
  const small = makeTestGraph('graph', { types: { run: '! grep -q TODO hello.txt' } });

  it.each([false, true])('shares polling across forty issues with a prior run: %s', async prior => {
    const where = world();
    for (let n = 8; n < 47; n++)
      writeIssueAt(
        issuePath(where.tracker, n),
        `---\ntitle: Issue ${n}\nstate: open\nauthor: morgan\nlabels: []\n---\nBody.\n`
      );
    let listings = 0;
    const cursors: string[] = [];
    const observed = spySubjects((tag, _, payload) => {
      if (tag === 'subjects.find') listings++;
      if (tag === 'subjects.events' && typeof payload === 'object' && payload && 'cursor' in payload)
        cursors.push(String(payload.cursor));
    }).pipe(Layer.provideMerge(makeFolderLayer(where.tracker)));
    const layer = Layer.mergeAll(observed, fileStore(where.data), hostSandbox(where.origin), replaySession([]));
    const unmarked = { ...small, workflows: {} };
    const started = '2026-10-16T00:00:00.000Z';
    if (prior)
      await Effect.runPromise(
        Effect.flatMap(Store, store =>
          store.put({
            ...begin(small.workflows.issue!, { id: 'run-7', subject: makeIssueSubject(7), started }),
            status: 'waiting',
          })
        ).pipe(Effect.provide(fileStore(where.data)))
      );
    await Effect.runPromise(scanIssuesAndRunningRuns(unmarked).pipe(Effect.provide(layer)));
    expect(listings).toBe(1);
    expect(cursors).toEqual(prior ? ['2026-10-15T23:59:59.999Z', ''] : ['']);
  });

  it('drives a commanded issue and a parked one with a new answer, and skips an unmarked one and one waiting with nothing new', async () => {
    const where = world();
    for (const n of [8, 9, 10])
      writeIssueAt(
        issuePath(where.tracker, n),
        `---\ntitle: Issue ${n}\nstate: open\nauthor: morgan\nlabels: []\n---\n\nBody ${n}.\n`
      );
    const at = '2026-10-16T00:00:00.000Z';
    const parked = (issue: number, status: Run['status']): Run => {
      const { statusUnsynced: _statusUnsynced, ...shown } = begin(small.workflows.issue!, {
        id: `run-${issue}`,
        subject: makeIssueSubject(issue),
        started: at,
      });
      return { ...shown, status };
    };
    const answer = '2026-10-16T00:00:05.000Z';
    say(where, {
      issue: 8,
      kind: 'comment',
      actor: 'morgan',
      trusted: true,
      at: answer,
      comment: { id: 'a', author: 'morgan', body: '/agent hi', at: answer },
    });
    const { specs, run } = services(where, [
      [start('a'), wrote('hello.txt', 'hello\n'), reply({ kind: 'ask', question: 'Done?' })],
      [start('b'), wrote('hello.txt', 'hello\n'), reply({ kind: 'ask', question: 'Done?' })],
    ]);
    for (const r of [parked(8, 'waiting'), parked(9, 'waiting')]) {
      mkdirSync(join(where.data, r.id), { recursive: true });
      writeFileSync(join(where.data, r.id, 'run.json'), JSON.stringify(r));
    }
    const touched = await run(scanIssuesAndRunningRuns(small));
    expect(touched.map(r => readIssueNumber(r.subject)).sort()).toEqual([7, 8]);
    expect(touched.find(r => readIssueNumber(r.subject) === 9)).toBeUndefined();
    expect(await run(Effect.flatMap(Store, s => s.list({ subject: makeIssueSubject(10) })))).toEqual([]);
    expect(specs).toHaveLength(2);
    expect(specs.map(s => s.prompt).join('\n')).toContain('hi');
    const nine = await run(Effect.flatMap(Store, s => s.read('run-9').pipe(Stream.runCollect)));
    expect(nine.filter(t => !('inputs' in t))).toHaveLength(0);
  });

  it('resumes a finished run on a comment that the repo-wide look has already passed', async () => {
    const where = world();
    writeIssueAt(
      issuePath(where.tracker, 9),
      '---\ntitle: Issue 9\nstate: open\nauthor: morgan\nlabels: []\n---\n\nBody 9.\n'
    );
    const done = (issue: number, started: string): Run => ({
      ...begin(small.workflows.issue!, { id: `run-${issue}`, subject: makeIssueSubject(issue), started }),
      status: 'done',
    });
    const { specs, run } = services(where, [[start('a'), reply({ kind: 'comment', body: 'gh-pages it is.' })]]);
    await run(
      Effect.flatMap(Store, s =>
        Effect.forEach([done(7, '2026-10-16T00:00:00.000Z'), done(9, '2026-10-19T00:00:00.000Z')], s.put)
      )
    );
    where.human('/agent use gh-pages', '2026-10-17T00:00:00.000Z');
    expect(await run(syncIssue(small))).toEqual([]);
    const touched = await run(scanIssuesAndRunningRuns(small));
    expect(touched.map(r => [r.id, r.status])).toEqual([['issue-7-20261017000000000', 'done']]);
    expect(specs[0]!.prompt).toContain('use gh-pages');
    expect(readFileSync(issuePath(where.tracker, 7, 'events.jsonl'), 'utf8')).toContain('gh-pages it is.');
  });

  it('looks at issues side by side, up to limits.parallel', async () => {
    const where = world();
    writeIssueAt(
      issuePath(where.tracker, 8),
      '---\ntitle: Issue 8\nstate: open\nauthor: morgan\nlabels: []\n---\n\nBody.\n'
    );
    say(where, comment(8, 'morgan', true, '/agent', '2026-10-16T00:00:00.000Z'));
    let open = 0;
    let most = 0;
    const both = Effect.runSync(Deferred.make<void>());
    const slow = Layer.succeed(Session, {
      open: () =>
        Stream.fromEffect(
          Effect.acquireUseRelease(
            Effect.sync(() => (most = Math.max(most, ++open))),
            () => Effect.suspend(() => (open === 2 ? Deferred.succeed(both, undefined) : Deferred.await(both))),
            () => Effect.sync(() => open--)
          )
        ).pipe(Stream.flatMap(() => Stream.make(start('s'), reply({ kind: 'ask', question: 'Which file?' })))),
    });
    const layer = Layer.mergeAll(
      makeFolderLayer(where.tracker),
      fileStore(where.data),
      hostSandbox(where.origin),
      slow
    );
    const touched = await Effect.runPromise(scanIssuesAndRunningRuns(small).pipe(Effect.provide(layer)));
    expect(touched.map(r => [readIssueNumber(r.subject), r.status]).sort()).toEqual([
      [7, 'waiting'],
      [8, 'waiting'],
    ]);
    expect(most).toBe(2);
  });

  it('parks a run whose session dies with an engine error and drives the others on', async () => {
    const where = world();
    writeIssueAt(
      issuePath(where.tracker, 8),
      '---\ntitle: Issue 8\nstate: open\nauthor: morgan\nlabels: []\n---\n\nDies.\n'
    );
    say(where, comment(8, 'morgan', true, '/agent', '2026-10-16T00:00:00.000Z'));
    const dying = Layer.succeed(Session, {
      open: spec =>
        spec.prompt.includes('Dies.')
          ? Stream.die(new Error('spawn E2BIG'))
          : Stream.make(start('s'), reply({ kind: 'ask', question: 'Which file?' })),
    });
    const layer = Layer.mergeAll(
      makeFolderLayer(where.tracker),
      fileStore(where.data),
      hostSandbox(where.origin),
      dying
    );
    const touched = await Effect.runPromise(scanIssuesAndRunningRuns(small).pipe(Effect.provide(layer)));
    expect(touched.map(r => [readIssueNumber(r.subject), r.status, r.reason ?? r.waiting?.on]).toSorted()).toEqual([
      [7, 'waiting', 'Which file?'],
      [8, 'waiting', 'engine'],
    ]);
  });
});
