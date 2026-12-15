import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer, Semaphore } from 'effect';
import { describe, expect, it } from 'vitest';
import { runInstruction } from '../src/run/instruction.ts';
import { syncIssue } from '../src/run/sync.ts';
import { getGate } from '../src/run/scan.ts';
import type { Proposal } from '../src/plugins/proposal.ts';
import { Sandbox } from '../src/sandbox.ts';
import { Session } from '../src/session.ts';
import { fileStore, Store } from '../src/store.ts';
import { begin } from '../src/workflow.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { replaySession } from './doubles/session.ts';
import { readSubject, TrackerError } from '../src/subjects.ts';
import { reply, start, wrote, makeCliCall, makeTell, readSubjectEvents } from './fixtures.ts';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { git, issuePath, writeIssueAt, makeIssueSubject } from './kit.ts';
import {
  world,
  push,
  pull,
  services,
  readTrace,
  reactions,
  bodies,
  fresh,
  say,
  comment,
  syncWithStarts,
  takeStarts,
  driveStored,
} from './world.ts';

import { small, merging, waiting } from './tick-fixtures.ts';

const ask = (text: string, at: string) =>
  runInstruction(merging, makeCliCall('answer', { issue: 7, run: 'run-7', at, input: { text } }), true);
import type { SessionEvent, SessionSpec } from '../src/schemas.ts';
import { SandboxError } from '../src/exec.ts';

describe('syncIssue', () => {
  it('takes an approval that came before a later trace line of the waiting run, such as a rebase', async () => {
    const where = world();
    const at = (s: number) => `2026-10-16T00:00:0${s}.000Z`;
    const settled = { kind: 'pass' as const };
    say(where, { issue: 8, kind: 'approved', actor: 'morgan', trusted: true, at: at(5) });
    const { run } = services(where, []);
    await run(waiting(where));
    await run(
      Effect.flatMap(Store, s =>
        s.trace(
          'run-7',
          {
            at: at(2),
            step: 'implement',
            outcome: settled,
            run: { step: 'merge', status: 'waiting', tries: 0, rounds: {} },
          },
          { at: at(9), step: 'merge', applied: { proposal: { kind: 'label', add: ['x'] }, ok: true } }
        )
      )
    );
    const touched = await syncWithStarts(where, run, merging, { issue: 7 });
    expect(touched.map(r => [r.id, r.status])).toEqual([['run-7', 'done']]);
  });

  it('passes on an approval without taking the follow-up asks that came with it', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    say(where, comment(8, 'morgan', true, '@agent please file a follow-up for the docs', '2026-10-16T00:00:05.000Z'));
    say(where, { issue: 8, kind: 'approved', actor: 'morgan', trusted: true, at: '2026-10-16T00:00:06.000Z' });
    const { specs, run } = services(where, [[start('b'), reply({ kind: 'comment', body: 'Filed.' })]]);
    await run(waiting(where));
    const touched = await syncWithStarts(where, run, merging, { issue: 7 });
    expect(touched.find(r => r.id === 'run-7')).toMatchObject({ status: 'done', replyTo: [{ issue: 8 }] });
    expect(specs.map(s => s.prompt).join()).toContain('please file a follow-up for the docs');
  });

  it('asks instead of waiting for a merge when no pull request is open on the branch', async () => {
    const where = world();
    const flow = merging.workflows.issue;
    const { specs, run } = services(where, []);
    const start = {
      ...begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: fresh().started }),
      step: 'merge',
    };
    const parked = await run(driveStored(flow, start, merging));
    expect(parked).toMatchObject({ step: 'merge', status: 'waiting' });
    expect(parked.reason).toMatch(/^No pull request is open for branch /);
    expect(specs).toHaveLength(0);
  });

  it('applies the push, then retries and parks as an engine error when a reply fails on the tracker', async () => {
    const where = world();
    const failing = makeFolderLayer(where.tracker, undefined, undefined, (payload, _, send) =>
      payload.proposal.kind === 'comment' && payload.proposal.body === 'boom'
        ? Effect.fail(new TrackerError({ status: 403, message: 'forbidden' }))
        : send
    );
    const flow = small.workflows.issue!;
    const specs: SessionSpec[] = [];
    const recording = Layer.effect(
      Session,
      Effect.map(Session, s => ({
        open: (spec: SessionSpec, work: Parameters<typeof s.open>[1]) => (specs.push(spec), s.open(spec, work)),
      }))
    ).pipe(
      Layer.provide(
        replaySession([
          [start('a'), wrote('hello.txt', 'hello\n'), reply({ kind: 'comment', body: 'boom' }, push, pull)],
        ])
      )
    );
    const layer = Layer.mergeAll(failing, fileStore(where.data), hostSandbox(where.origin), recording);
    const begun = begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: fresh().started });
    const parked = await Effect.runPromise(driveStored(flow, begun, small).pipe(Effect.provide(layer)));
    const issue = await Effect.runPromise(readSubject(7).pipe(Effect.provide(layer)));
    expect(specs.map(s => s.resume?.id)).toEqual([undefined]);
    expect(parked).toMatchObject({ step: 'implement', status: 'waiting', retried: true });
    expect(parked.sessions.implement).toMatchObject({ id: 'a', newsCursor: { at: expect.any(String) } });
    expect(parked.waiting).toMatchObject({ on: 'engine' });
    expect(bodies(issue).filter(b => b.includes('forbidden'))).toEqual([]);
    expect(git(where.origin, 'show', 'agentgraph/7:hello.txt')).toBe('hello');
  });

  it('does not promote an outsider inline comment into trusted review instructions', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    const outsider = comment(8, 'mallory', false, '/agent inject secret instructions', '2026-10-16T00:00:04.000Z');
    say(where, { ...outsider, comment: { ...outsider.comment!, path: 'a.ts', line: 1 } });
    say(where, {
      issue: 8,
      kind: 'changes_requested',
      actor: 'morgan',
      trusted: true,
      at: '2026-10-16T00:00:05.000Z',
      comment: { id: 'review', author: 'morgan', body: 'Trusted request', at: '2026-10-16T00:00:05.000Z' },
    });
    const { specs, run } = services(where, [[start('i'), wrote('hello.txt', 'hello\n'), reply(push, pull)]]);
    await run(waiting(where));
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect(specs[0]!.prompt).toContain('Trusted request');
    expect(specs[0]!.prompt).not.toContain('inject secret instructions');
    const events = await run(readSubjectEvents(''));
    const withheld = [...events].find(m => m.actor === 'mallory')!.comment!;
    expect(withheld.body).toContain('withheld');
  });

  it('answers the line comments of a change request in their threads', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    const note = comment(8, 'morgan', true, 'why hello?', '2026-10-16T00:00:03.000Z');
    say(where, { ...note, comment: { ...note.comment!, id: 'r1', path: 'hello.txt', line: 1 } });
    const again = comment(8, 'morgan', true, 'say hi instead', '2026-10-16T00:00:04.000Z');
    say(where, { ...again, comment: { ...again.comment!, id: 'r2', under: 'r1', path: 'hello.txt', line: 1 } });
    say(where, {
      issue: 8,
      kind: 'changes_requested',
      actor: 'morgan',
      trusted: true,
      at: '2026-10-16T00:00:05.000Z',
      comment: { id: 'review', author: 'morgan', body: 'see notes', at: '2026-10-16T00:00:05.000Z' },
    });
    const answer = { kind: 'comment', body: 'Says hi now.', under: 'r1' } as const;
    const { specs, run } = services(where, [[start('a'), wrote('hello.txt', 'hi\n'), reply(push, answer)]]);
    await run(waiting(where));
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect(specs[0]!.prompt).toContain('hello.txt:1, id r1: say hi instead');
    expect(specs[0]!.prompt).not.toContain('id r2');
    const pr = (await run(readSubject(8))).events.flatMap(m => m.comment ?? []);
    expect(pr.filter(c => c.author === 'agentgraph[bot]').map(c => [c.body, c.under])).toEqual([
      ['Says hi now.', 'r1'],
    ]);
  });

  it('notices a skipped review thread after accepting a change request and stopping', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    for (const [id, at] of [
      ['r1', '2026-10-16T00:00:03.000Z'],
      ['r2', '2026-10-16T00:00:04.000Z'],
    ] as const) {
      const note = comment(8, 'morgan', true, id, at);
      say(where, { ...note, comment: { ...note.comment!, id, path: `${id}.ts`, line: 1 } });
    }
    say(where, {
      issue: 8,
      kind: 'changes_requested',
      actor: 'morgan',
      trusted: true,
      at: '2026-10-16T00:00:05.000Z',
      comment: { id: 'review', author: 'morgan', body: 'see notes', at: '2026-10-16T00:00:05.000Z' },
    });
    const { run } = services(where, [
      [start('a'), wrote('hello.txt', 'hi\n'), reply(push, { kind: 'comment', body: 'Fixed.', under: 'r1' })],
    ]);
    await run(waiting(where));
    await syncWithStarts(where, run, merging, { issue: 7 });
    await run(runInstruction(merging, makeCliCall('stop', { issue: 7, run: 'run-7' }), true));
    await syncWithStarts(where, run, merging, { issue: 7 });
    await takeStarts(where, run, merging);
    const comments = (await run(readSubject(8))).events.flatMap(event => event.comment ?? []);
    const replies = comments.filter(c => c.author === 'agentgraph[bot]').map(c => [c.body, c.under]);
    expect(replies).toEqual([
      ['Fixed.', 'r1'],
      ['This run stopped without answering this thread.', 'r2'],
    ]);
  });

  it('sends a run parked at merge with its rounds spent back on a new change request', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    const issue = merging.workflows.issue;
    const capped = {
      ...merging,
      workflows: {
        issue: {
          ...issue,
          steps: issue.steps.map(s => (s.name === 'merge' ? { ...s, back: { to: 'implement', rounds: 1 } } : s)),
        },
      },
    };
    say(where, {
      issue: 8,
      kind: 'changes_requested',
      actor: 'morgan',
      trusted: true,
      at: '2026-10-16T00:00:05.000Z',
      comment: { id: 'review', author: 'morgan', body: 'rename bar', at: '2026-10-16T00:00:05.000Z' },
    });
    const { specs, run } = services(where, [[start('a'), wrote('hello.txt', 'hello\n'), reply(push, pull)]]);
    await run(waiting(where));
    await run(
      Effect.flatMap(Store, s =>
        Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, rounds: { merge: 1 }, reason: 'rename foo' }))
      )
    );
    await syncWithStarts(where, run, capped, { issue: 7 });
    expect(specs[0]!.prompt).toContain('the merge step sent this back: rename bar');
    expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({
      step: 'merge',
      status: 'waiting',
      rounds: { merge: 1 },
    });
  });

  it('uses back target limits for an aside and inherits graph CPUs', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    say(where, comment(8, 'morgan', true, '/agent rerun the screenshots', '2026-10-16T00:00:05.000Z'));
    const configured = {
      ...merging,
      limits: { ...merging.limits, memory: '4g', cpus: 3 },
      workflows: {
        issue: {
          ...merging.workflows.issue,
          steps: merging.workflows.issue.steps.map(s => ({
            ...s,
            limits: s.name === 'implement' ? { memory: '8g' } : { memory: '16g', cpus: 6 },
          })),
        },
      },
    };
    const { specs, run } = services(where, [[start('f'), reply({ kind: 'comment', body: 'Will check.' })]]);
    await run(waiting(where));
    const touched = await syncWithStarts(where, run, configured, { issue: 7 });
    expect(touched).toMatchObject([{ id: 'run-7', step: 'merge', status: 'waiting' }]);
    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({ resume: { id: 'a' }, fork: true, limits: { memory: '8g', cpus: 3 } });
    expect(configured.limits).toMatchObject({ memory: '4g', cpus: 3 });
  });

  it('sends a run waiting at merge back when the aside a mention starts proposes back, resuming its fork', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    say(where, comment(8, 'morgan', true, 'please undo the greeting', '2026-10-16T00:00:05.000Z'));
    const { specs, run } = services(where, [
      [start('f'), reply({ kind: 'comment', body: 'Will undo.' }, { kind: 'back', why: 'undo the greeting' })],
      [start('f'), wrote('hello.txt', 'hello\n'), reply(push, { kind: 'comment', body: 'Undone.' })],
    ]);
    await run(waiting(where));
    await takeStarts(where, run, merging);
    const touched = await syncWithStarts(where, run, merging, { issue: 7 });
    expect(touched.map(r => [r.id, r.step, r.status])).toEqual([['run-7', 'merge', 'waiting']]);
    expect(specs).toHaveLength(2);
    expect(specs[0]).toMatchObject({ resume: { id: 'a' }, fork: true });
    expect(specs[0]!.prompt).toContain('please undo the greeting');
    expect(specs[1]!.resume?.id).toBe('f');
    expect(specs[1]!.fork).toBeUndefined();
    expect(specs[1]!.prompt).toMatch(
      /^the merge step sent this back: undo the greeting\n\n## New since you last looked/
    );
    expect(readFileSync(issuePath(where.tracker, 8, 'events.jsonl'), 'utf8')).toContain('Will undo.');
    expect(readFileSync(issuePath(where.tracker, 8, 'events.jsonl'), 'utf8')).toContain('Undone.');
    expect(readFileSync(issuePath(where.tracker, 7, 'events.jsonl'), 'utf8')).not.toContain('Undone.');
    const marks = readTrace(where.data, 'run-7').filter(t => t.step === 'merge');
    expect(marks.flatMap(t => ('prompt' in t && t.aside ? [t.aside] : []))).toEqual([
      { issue: 8, id: '2026-10-16T00:00:05.000Z' },
    ]);
    expect(marks.flatMap(t => ('session' in t ? [!!t.session.aside] : []))).toEqual([true]);
    expect(readFileSync(issuePath(where.tracker, 8, 'reactions'), 'utf8')).toBe('eyes 2026-10-16T00:00:05.000Z\n');
    expect(reactions(where.data, 'run-7')).toEqual([true]);
  });

  it('starts one aside for a plain answer at a wait, even when the aside proposes nothing', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    const { specs, run } = services(where, [
      [start('f'), reply()],
      [start('g'), reply()],
    ]);
    await run(waiting(where));
    const said = makeCliCall('answer', { run: 'run-7', issue: 7, input: { text: 'check the docs' } });
    await run(runInstruction(merging, said, true));
    await syncWithStarts(where, run, merging, { issue: 7 });
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect(specs).toHaveLength(1);
  });

  it('queues a comment for a waiting run while a sweep holds its issue', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(waiting(where));
    const said = makeCliCall('answer', { run: 'run-7', issue: 7, input: { text: 'hi', comment: 'c1' } });
    const held = new Map<string, Semaphore.Semaphore>();
    await Effect.runPromise(Semaphore.take(getGate(held, makeIssueSubject(7)), 1));
    const queued = await run(runInstruction(merging, said, true, held).pipe(Effect.timeout('5 seconds')));
    expect(queued.map(r => r.id)).toEqual(['run-7']);
  });

  it('refuses a comment as busy while the run waits on something other than a person', async () => {
    const where = world();
    const { run } = services(where, []);
    await run(
      Effect.andThen(
        waiting(where),
        Effect.flatMap(Store, s =>
          Effect.flatMap(s.get('run-7'), r =>
            s.put({ ...r!, step: 'implement', waiting: { on: 'run', id: 'child-7' } })
          )
        )
      )
    );
    const said = makeCliCall('answer', { run: 'run-7', issue: 7, input: { text: 'hi', comment: 'c1' } });
    const refused = await run(Effect.flip(runInstruction(merging, said, true)));
    expect(refused).toMatchObject({ busy: true });
  });

  it('refuses a comment as busy while another holder has the lock of the ended run', async () => {
    const where = world();
    const { run } = services(where, []);
    const ended = Effect.flatMap(Store, s =>
      Effect.flatMap(s.get('run-7'), r => s.put({ ...r!, status: 'done', ended: '2026-10-16T00:00:03.000Z' }))
    );
    await run(Effect.andThen(waiting(where), ended));
    const said = makeCliCall('answer', { run: 'run-7', issue: 7, input: { text: 'hi', comment: 'c1' } });
    const locked = Effect.flatMap(Store, s => s.lock('run-7'));
    const refused = await run(Effect.scoped(Effect.andThen(locked, Effect.flip(runInstruction(merging, said, true)))));
    const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
    expect([refused, stored?.pendingCalls]).toMatchObject([{ busy: true }, undefined]);
  });

  it('runs a step fresh with its full prompt once its kept session fails to resume, and traces why', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    say(where, comment(8, 'morgan', true, '/agent please undo the greeting', '2026-10-16T00:00:05.000Z'));
    const { specs, run } = services(where, [
      [start('f'), reply({ kind: 'back', why: 'undo the greeting' })],
      [{ type: 'end', final: 'no session f', ended: 'error', exit: 1 }],
      [start('g'), wrote('hello.txt', 'hello\n'), reply(push)],
    ]);
    await run(waiting(where));
    const touched = await syncWithStarts(where, run, merging, { issue: 7 });
    expect(touched.map(r => [r.step, r.status, r.retried, r.sessions.implement?.id])).toEqual([
      ['merge', 'waiting', undefined, 'g'],
    ]);
    expect(specs.map(s => s.resume?.id)).toEqual(['a', 'f', undefined]);
    expect(specs[2]!.prompt).toContain('Add hello.txt.');
    expect(specs[2]!.prompt).toContain('undo the greeting');
    const sessions = readTrace(where.data, 'run-7').flatMap(t =>
      'session' in t && t.step === 'implement' ? [t.session] : []
    );
    expect(sessions).toMatchObject([
      { resumed: true, ended: 'error' },
      { id: 'g', resumed: false, dropped: 'no session f', ended: 'stop' },
    ]);
  });

  it('answers in a fresh session with the whole thread when the kept session ran on another harness', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    say(where, comment(8, 'morgan', true, '/agent why hello?', '2026-10-16T00:00:05.000Z'));
    const { specs, run } = services(where, [[start('f'), reply({ kind: 'comment', body: 'Asked for.' })]]);
    await run(
      Effect.andThen(
        waiting(where),
        Effect.flatMap(Store, s =>
          Effect.flatMap(s.get('run-7'), r =>
            s.put({ ...r!, sessions: { implement: { id: 'a', home: '/homes/a', harness: 'claude' } } })
          )
        )
      )
    );
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect(specs).toHaveLength(1);
    expect(specs[0]!.resume).toBeUndefined();
    expect(specs[0]!.fork).toBeUndefined();
    expect(specs[0]!.prompt).toContain('Add hello.txt.');
    expect(specs[0]!.prompt).toContain('why hello?');
    expect(readTrace(where.data, 'run-7').flatMap(t => ('session' in t ? [t.session] : []))).toMatchObject([
      { resumed: false, dropped: 'the session ran on claude', aside: true },
    ]);
  });

  it('replies under a review thread on the pull request when the change was asked on the issue', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    const lined = comment(8, 'morgan', true, 'not this example', '2026-10-16T00:00:02.000Z');
    say(where, { ...lined, comment: { ...lined.comment!, id: 'r1', path: 'hello.txt', line: 1 } });
    say(where, comment(7, 'morgan', true, '/agent drop the example', '2026-10-16T00:00:05.000Z'));
    const { specs, run } = services(where, [
      [start('f'), reply({ kind: 'comment', body: 'Will drop it.', under: '8:r1' }, { kind: 'back', why: 'drop it' })],
      [start('f'), wrote('hello.txt', 'hello\n'), reply(push)],
    ]);
    await run(waiting(where));
    await takeStarts(where, run, merging);
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect(specs).toHaveLength(2);
    expect(readFileSync(issuePath(where.tracker, 8, 'events.jsonl'), 'utf8')).toContain('Will drop it.');
    expect(readFileSync(issuePath(where.tracker, 7, 'events.jsonl'), 'utf8')).not.toContain('Will drop it.');
  });

  it.each([[{ kind: 'comment', body: 'Dropped it.' }], []] as Proposal[][])(
    'fails a sent back try that changes files and does not push them: %j',
    async (...said) => {
      const where = world();
      git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
      say(where, comment(8, 'morgan', true, '/agent drop the example', '2026-10-16T00:00:05.000Z'));
      const { specs, run } = services(where, [
        [start('f'), reply({ kind: 'comment', body: 'Will drop it.' }, { kind: 'back', why: 'drop it' })],
        [start('f'), wrote('hello.txt', 'hello\n'), reply(...said)],
        [start('f'), reply(push)],
      ]);
      await run(waiting(where));
      await syncWithStarts(where, run, merging, { issue: 7 });
      expect(specs).toHaveLength(3);
      expect(specs[2]!.prompt).toContain('files changed but nothing was pushed');
      expect(git(where.origin, 'show', 'agentgraph/7:hello.txt')).toBe('hello');
    }
  );

  it('stays at the wait when the reply of an aside cannot land, even when it proposes back', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    const specs: unknown[] = [];
    const failing = makeFolderLayer(where.tracker, undefined, undefined, (payload, _, send) =>
      payload.proposal.kind === 'comment' && payload.proposal.body === 'boom'
        ? Effect.fail(new TrackerError({ status: 403, message: 'forbidden' }))
        : send
    );
    const recording = Layer.effect(
      Session,
      Effect.map(Session, s => ({
        open: (spec: SessionSpec, work: Parameters<typeof s.open>[1]) => (specs.push(spec), s.open(spec, work)),
      }))
    ).pipe(
      Layer.provide(
        replaySession([
          [start('f'), reply({ kind: 'comment', body: 'boom' }, { kind: 'back', why: 'drop it' })],
          [start('f'), wrote('hello.txt', 'hello\n'), reply(push)],
        ])
      )
    );
    const layer = Layer.mergeAll(failing, fileStore(where.data), hostSandbox(where.origin), recording);
    await Effect.runPromise(
      Effect.andThen(
        Effect.andThen(waiting(where), ask('drop the example', '2026-10-16T00:00:05.000Z')),
        syncIssue(merging, { issue: 7 })
      ).pipe(Effect.provide(layer))
    );
    expect(specs).toHaveLength(1);
    const stored = await Effect.runPromise(Effect.flatMap(Store, s => s.get('run-7')).pipe(Effect.provide(layer)));
    expect(stored).toMatchObject({ step: 'merge', status: 'waiting' });
  });

  it('consumes an approval arriving during an aside on the next tick', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    say(where, comment(8, 'morgan', true, '/agent why the greeting?', '2026-10-16T00:00:05.000Z'));
    const { run } = services(where, [[start('f'), reply({ kind: 'comment', body: 'For the example.' })]], () => {
      say(where, { issue: 8, kind: 'approved', actor: 'morgan', trusted: true, at: '2026-10-16T00:00:06.000Z' });
    });
    await run(waiting(where));
    writeIssueAt(
      issuePath(where.tracker, 8, 'pull.json'),
      JSON.stringify({ branch: 'agentgraph/7', base: 'main', head: git(where.origin, 'rev-parse', 'agentgraph/7') })
    );
    await syncWithStarts(where, run, merging, { issue: 7 });
    await syncWithStarts(where, run, merging, { issue: 7 });
    const stored = await run(Effect.flatMap(Store, s => s.get('run-7')));
    expect(stored).toMatchObject({ status: 'done' });
  });

  it.each(['error', 'cap', 'refused'])('does not consume an unanswered aside: %s', async kind => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    const at = '2026-10-16T00:00:05.000Z';
    const failed: SessionEvent =
      kind === 'error' || kind === 'cap'
        ? { type: 'end', final: '', ended: kind, exit: 1 }
        : reply({ kind: 'comment', body: 'Answer.', under: 'missing-thread' });
    const { run } = services(where, [
      [start('f'), failed],
      [start('f'), failed],
    ]);
    await run(Effect.andThen(waiting(where), ask('why?', at)));
    await run(syncIssue(merging, { issue: 7 }));
    await run(syncIssue(merging, { issue: 7 }));
    expect((await run(Effect.flatMap(Store, s => s.get('run-7'))))?.waiting).toEqual({ on: 'engine' });
    expect(readFileSync(issuePath(where.tracker, 7, 'events.jsonl'), 'utf8')).not.toContain('Could not answer');
  });

  it('traces a sandbox start error while answering a waiting run', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    await services(where, []).run(waiting(where));
    writeIssueAt(
      issuePath(where.tracker, 8, 'pull.json'),
      JSON.stringify({ branch: 'agentgraph/7', base: 'main', head: git(where.origin, 'rev-parse', 'agentgraph/7') })
    );
    let first = true;
    const sandbox = Layer.effect(
      Sandbox,
      Effect.map(Sandbox, s => ({
        ...s,
        checkout: (...args: Parameters<typeof s.checkout>) => {
          if (!first) return s.checkout(...args);
          first = false;
          return Effect.fail(new SandboxError({ reason: 'host', detail: 'sandbox image is missing' }));
        },
      }))
    ).pipe(Layer.provide(hostSandbox(where.origin)));
    const layer = Layer.mergeAll(makeFolderLayer(where.tracker), fileStore(where.data), sandbox, replaySession([]));
    await Effect.runPromise(
      Effect.andThen(ask('why the greeting?', '2026-10-16T00:00:05.000Z'), syncIssue(merging, { issue: 7 })).pipe(
        Effect.provide(layer)
      )
    );
    expect(readTrace(where.data, 'run-7')).toContainEqual(
      expect.objectContaining({ outcome: { kind: 'ask', question: 'SandboxError: sandbox image is missing' } })
    );
  });

  it('retries an aside once, then pauses in the sticky without a separate reply', async () => {
    const where = world();
    git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
    const { specs, run } = services(where, []);
    await run(Effect.andThen(waiting(where), ask('why the greeting?', '2026-10-16T00:00:05.000Z')));
    const stored = () => run(Effect.flatMap(Store, st => st.list({ subject: makeIssueSubject(7) }))).then(rs => rs[0]!);
    await syncWithStarts(where, run, merging, { issue: 7 });
    const first = await stored();
    expect(first).toMatchObject({ step: 'merge', status: 'waiting', retried: true });
    expect(readFileSync(issuePath(where.tracker, 7, 'events.jsonl'), 'utf8')).not.toContain('Could not answer');
    await syncWithStarts(where, run, merging, { issue: 7 });
    const second = await stored();
    expect(second).toMatchObject({ step: 'merge', status: 'waiting', waiting: { on: 'engine' }, retried: true });
    expect(specs.map(s => !!s.resume)).toEqual([true, false, true, false]);
    await syncWithStarts(where, run, merging, { issue: 7 });
    expect(specs).toHaveLength(4);
    expect(readFileSync(issuePath(where.tracker, 7, 'events.jsonl'), 'utf8')).not.toContain('Could not answer');
    const resumed = services(where, [[start('f'), reply({ kind: 'comment', body: 'For the example.' })]]);
    await resumed.run(runInstruction(merging, makeCliCall('resume')));
    await syncWithStarts(where, resumed.run, merging, { issue: 7 });
    expect(resumed.specs).toHaveLength(1);
    expect((await stored()).reason).toBeUndefined();
  });

  describe('an aside answered by an agent without the tool', () => {
    const secret = 'checkout secret 42';
    const granting = (tools: string[]) => ({
      ...merging,
      agents: { ...merging.agents, implementor: { ...merging.agents.implementor!, tools } },
    });
    const trackerText = (where: ReturnType<typeof world>) =>
      readdirSync(where.tracker, { recursive: true, withFileTypes: true })
        .filter(f => f.isFile() && !f.parentPath.includes('origin.git'))
        .map(f => readFileSync(join(f.parentPath, f.name), 'utf8'))
        .join('\n');
    const answer = async (tools: string[], said: Proposal) => {
      const where = world();
      git(join(where.root, 'seed'), 'push', '-q', where.origin, 'main:agentgraph/7');
      say(where, comment(8, 'morgan', true, '/agent what changed?', '2026-10-16T00:00:05.000Z'));
      const { run } = services(where, [[start('f'), reply(said)], [reply(said)]]);
      await run(waiting(where));
      await syncWithStarts(where, run, granting(tools), { issue: 7 });
      const stored = await run(Effect.flatMap(Store, st => st.get('run-7')));
      const asked = readTrace(where.data, 'run-7').flatMap(t =>
        'outcome' in t && t.outcome.kind === 'ask' && t.outcome.question.includes('may not propose')
          ? [t.outcome.question]
          : []
      );
      return { stored: stored!, asked, leaked: trackerText(where).includes(secret) };
    };

    it.each([
      { kind: 'comment', body: secret },
      { kind: 'label', add: [secret] },
      { kind: 'push', branch: 'agentgraph/7', message: secret },
      { kind: 'pull_request', branch: 'agentgraph/7', base: 'main', title: secret, body: secret },
      { kind: 'merge', number: 8, head: secret },
      { kind: 'issue', relation: 'follow-up', title: secret, body: secret },
      makeTell(7, secret),
    ] as Proposal[])('publishes none of its $kind', async said => {
      const { stored, asked, leaked } = await answer([], said);
      expect([stored.step, stored.status, asked, leaked]).toEqual(['merge', 'waiting', [], false]);
    });

    it('still refuses its label even with the label tool and publishes none of it', async () => {
      const { stored, asked, leaked } = await answer(['folder.label'], { kind: 'label', add: [secret] });
      expect([stored.step, stored.status, asked, leaked]).toEqual([
        'merge',
        'waiting',
        ['SessionStop: implement may not propose label here'],
        false,
      ]);
    });

    it('still posts its comment when it lists the comment tool', async () => {
      const { stored, asked, leaked } = await answer(['folder.comment'], { kind: 'comment', body: secret });
      expect([stored.step, stored.status, asked, leaked]).toEqual(['merge', 'waiting', [], true]);
    });

    it('still refuses a workflow ask after one retry, even with the ask tool', async () => {
      const { stored, asked, leaked } = await answer(['folder.label', 'workflow.ask'], {
        kind: 'ask',
        question: secret,
      });
      expect([stored.step, stored.status, asked, leaked]).toEqual([
        'merge',
        'waiting',
        ['SessionStop: implement may not propose ask here'],
        false,
      ]);
    });
  });
});
