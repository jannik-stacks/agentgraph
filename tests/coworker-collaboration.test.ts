import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Effect, Layer, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';
import { scanIssuesAndRunningRuns } from '../src/run/scan.ts';
import { syncIssue } from '../src/run/sync.ts';
import { readSubject, Subjects, TrackerError } from '../src/subjects.ts';
import { readIssueNumber } from '../src/event.ts';
import { type Event } from '../src/plugins/events.ts';
import { Session } from '../src/session.ts';
import { fileStore, Store } from '../src/store.ts';
import { begin, transition } from '../src/workflow.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { replaySession } from './doubles/session.ts';
import { makeTestGraph, reply, start, wrote } from './fixtures.ts';
import { runInstruction } from '../src/run/instruction.ts';
import { callAs, findStatus, git, issuePath, writeIssueAt, makeIssueSubject } from './kit.ts';
import { makeWatchHost } from '../src/run/watch.ts';
import { engine } from '../src/requests.ts';
import {
  replyHint,
  world,
  push,
  pull,
  services,
  readTrace,
  bodies,
  driveStored,
  fresh,
  say,
  comment,
  check,
  pullRequest,
  syncWithStarts,
  takeStarts,
} from './world.ts';
import { writeRun } from '../src/run/settle.ts';
import { type SessionEvent, type SessionSpec } from '../src/schemas.ts';

describe('coworker', () => {
  const small = makeTestGraph('graph', { types: { run: '! grep -q TODO hello.txt' } });
  const flow = small.workflows.issue!;
  const begun = () => ({
    ...begin(flow, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
    definition: small.definition!,
  });

  it('prompts a fresh session with the issue, its pull request and its checks', async () => {
    const where = world();
    pullRequest(where);
    say(where, comment(8, 'ana', true, 'mind the edge case', '2026-10-16T00:00:02.000Z'));
    say(where, check(8, 'test', 'failure', '2026-10-16T00:00:03.000Z'));
    const { specs, run } = services(where, [[start('a'), wrote('hello.txt', 'hello\n'), reply(push, pull)]]);
    await run(driveStored(flow, begun(), small));
    expect(specs[0]!.prompt).toContain('## Pull request #8 Add hello');
    expect(specs[0]!.prompt).toContain('#7 @morgan: /agent');
    expect(specs[0]!.prompt).toContain('#8 @ana: mind the edge case');
    expect(specs[0]!.prompt).toContain('#8 check test: failure');
    expect(specs[0]!.prompt).toContain('holds what is new');
    expect(specs[0]!.read).toEqual([expect.any(String), '/output']);
    expect(specs[0]!.prompt).toContain(specs[0]!.read![0]!);
  });

  const parked = async (where: ReturnType<typeof world>, turns: SessionEvent[][]) => {
    pullRequest(where);
    const s = services(where, [[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })], ...turns]);
    const asked = await s.run(driveStored(flow, begun(), small));
    expect(asked).toMatchObject({ status: 'waiting', sessions: { implement: { id: 'a' } } });
    return { ...s, asked };
  };
  const later = (s: number) => `2099-01-01T00:00:0${s}.000Z`;

  it('catches a resumed session up on what people said and pushed while it was parked, and nothing older', async () => {
    const where = world();
    const { specs, run, asked } = await parked(where, [[start('a'), reply({ kind: 'comment', body: 'ok' })]]);
    say(where, comment(7, 'morgan', true, '/agent hello', later(1)));
    say(where, {
      issue: 8,
      kind: 'commit',
      actor: 'ana',
      trusted: false,
      at: later(2),
      commit: { sha: 'abcdef123', title: 'Tweak the greeting' },
    });
    await run(driveStored(flow, transition(flow, asked, { kind: 'answer', text: 'hello' }), small));
    expect(specs[1]!.resume?.id).toBe('a');
    expect(specs[1]!.prompt.split('\n\nPeople may comment')[0]).toBe(
      'hello\n\n## New since you last looked\n\n#7 @morgan: /agent hello\n\n#8 @ana pushed abcdef1 Tweak the greeting'
    );
  });

  it('names the news file inside the sandbox to a resumed session', async () => {
    const where = world();
    const { specs, run, asked } = await parked(where, [[start('a'), reply({ kind: 'comment', body: 'ok' })]]);
    await run(driveStored(flow, transition(flow, asked, { kind: 'answer', text: 'hello' }), small));
    expect(specs[1]!.prompt).toContain('/input/news.md holds what is new');
    expect(specs[1]!.read).toEqual(['/input', '/output']);
  });

  it('resumes with only the feedback when nothing is new, and names a moved base and a flipped check', async () => {
    const where = world();
    say(where, check(8, 'test', 'failure', '2026-10-16T00:00:00.500Z'));
    const { specs, run, asked } = await parked(where, [
      [start('a'), reply({ kind: 'ask', question: 'And now?' })],
      [start('a'), reply({ kind: 'comment', body: 'ok' })],
    ]);
    const again = await run(driveStored(flow, transition(flow, asked, { kind: 'answer', text: 'hello' }), small));
    expect(specs[1]!.prompt.split('\n\nPeople may comment')[0]).toBe('hello');
    pullRequest(where, 'b2');
    say(where, check(8, 'test', 'success', later(3)));
    await run(driveStored(flow, transition(flow, again, { kind: 'answer', text: 'go on' }), small));
    expect(specs[2]!.prompt.split('\n\nPeople may comment')[0]).toBe(
      'go on\n\n## New since you last looked\n\nThe base main moved to b2.\n\n#8 check test: success'
    );
  });

  it('writes what a tellRun says into the news file outside the checkout, never through links in the checkout', () => {
    const where = world();
    const target = join(where.tracker, 'victim.txt');
    writeFileSync(target, 'keep\n');
    return serving(where, async call => {
      const seen: string[] = [];
      const opened: SessionSpec[] = [];
      const turn = [start('a'), reply(push, pull)];
      const session = Layer.effect(
        Session,
        Effect.map(Session, s => ({
          open: (spec: SessionSpec, work: Parameters<typeof s.open>[1]) =>
            opened.push(spec) > 1
              ? s.open(spec, work)
              : Stream.fromEffect(
                  Effect.gen(function* () {
                    expect(/(\S+) holds what is new/.exec(spec.prompt)![1]).toBe('/input/news.md');
                    expect(spec.read).toEqual(['/input', '/output']);
                    const file = join(spec.input!, 'news.md');
                    expect(file.startsWith(spec.dir)).toBe(false);
                    mkdirSync(join(spec.dir, '.agentgraph'));
                    symlinkSync(target, join(spec.dir, '.agentgraph', 'news.md'));
                    symlinkSync(where.tracker, join(spec.dir, 'news'));
                    seen.push(readFileSync(file, 'utf8'));
                    yield* Effect.promise(() => call(engine.tellRun, { id: 'run-7', text: 'also say bye' }));
                    yield* Effect.promise(() =>
                      vi.waitFor(() => expect(readFileSync(file, 'utf8')).toContain('also say bye'))
                    );
                    seen.push(readFileSync(file, 'utf8'));
                    writeFileSync(join(spec.dir, 'hello.txt'), 'hello\n');
                    rmSync(join(spec.dir, '.agentgraph'), { recursive: true });
                    rmSync(join(spec.dir, 'news'));
                  })
                ).pipe(Stream.flatMap(() => s.open(spec, work))),
        }))
      ).pipe(Layer.provide(replaySession([turn, turn])));
      const layer = Layer.mergeAll(
        makeFolderLayer(where.tracker),
        fileStore(where.data),
        hostSandbox(where.origin),
        session
      );
      const agents = Object.fromEntries(
        Object.entries(small.agents).map(([k, a]) => [k, { ...a, tools: [...a.tools, 'read'] }])
      );
      const done = await Effect.runPromise(
        driveStored(flow, begun(), { ...small, agents }).pipe(Effect.provide(layer))
      );
      expect(done.status).toBe('done');
      expect(seen).toEqual(['Nothing new yet.\n', '## New since you last looked\n\n@teller: also say bye\n']);
      expect(opened).toHaveLength(2);
      expect(git(where.origin, 'show', 'agentgraph/7:hello.txt')).toBe('hello');
      expect(git(where.origin, 'ls-tree', '-r', '--name-only', 'agentgraph/7')).not.toContain('.agentgraph');
      expect(readFileSync(target, 'utf8')).toBe('keep\n');
    });
  });

  const during = (
    where: ReturnType<typeof world>,
    m: Event | (() => Promise<unknown>),
    turns: SessionEvent[][],
    cut = false
  ) => {
    const specs: SessionSpec[] = [];
    const session = Layer.effect(
      Session,
      Effect.map(Session, s => ({
        open: (spec: SessionSpec, work: Parameters<typeof s.open>[1]) => {
          if (specs.push(spec) > 1) return s.open(spec, work);
          const said = Stream.fromEffectDrain(
            typeof m === 'function' ? Effect.promise(m) : Effect.sync(() => say(where, m))
          );
          if (!cut) return Stream.concat(said, s.open(spec, work));
          return Stream.make(start('a')).pipe(Stream.concat(said), Stream.concat(Stream.never));
        },
      }))
    ).pipe(Layer.provide(replaySession(turns)));
    const layer = Layer.mergeAll(
      makeFolderLayer(where.tracker),
      fileStore(where.data),
      hostSandbox(where.origin),
      session
    );
    const go = (w: typeof flow) =>
      Effect.runPromise(driveStored(w, begun(), small).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())));
    return { specs, go };
  };
  const greet = [start('a'), wrote('hello.txt', 'hello\n'), reply(push, pull)];
  it('queue: a comment made while the session works applies once the try ends, as an answer would', async () => {
    const where = world();
    const asks = [start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })];
    const bye = async () => {
      say(where, comment(7, 'ana', true, '/agent say bye too', later(1)));
      await takeStarts(where, services(where, []).run, small);
    };
    const { specs, go } = during(where, bye, [asks, greet]);
    const done = await go(flow);
    expect(done).toMatchObject({ status: 'done', answers: [{ question: 'Hello or hi?', answer: 'say bye too' }] });
    expect(specs).toHaveLength(2);
    expect(specs[1]!.prompt.startsWith('say bye too')).toBe(true);
  });

  it('hears a stop posted during the session before applying the session reply', async () => {
    const where = world();
    const stop = async () => {
      say(where, comment(7, 'morgan', true, '/agent:stop', later(1)));
      await takeStarts(where, services(where, []).run, small);
    };
    const { go } = during(where, stop, [[start('a'), reply({ kind: 'ask', question: 'Late question' })]]);
    const done = await go(flow);
    expect(done.status).toBe('stopped');
    expect(
      readTrace(where.data, done.id).filter(
        t => 'applied' in t && t.applied.proposal.kind === 'comment' && t.applied.proposal.body === 'Late question'
      )
    ).toEqual([]);
  });

  const serving = async (
    where: ReturnType<typeof world>,
    test: (call: ReturnType<typeof callAs>) => Promise<void>,
    graph = small
  ) => {
    const { run } = services(where, []);
    const watching = makeWatchHost();
    await watching.serve({
      name: basename(dirname(where.data)),
      repo: 'acme/app',
      dir: where.tracker,
      every: 5,
      data: where.data,
      graph,
      tracker: 'folder',
      drive: instruction => run(runInstruction(graph, instruction, true)),
    });
    await test(callAs('teller')).finally(() => watching.stop());
  };
  const told = { id: 'run-7', text: 'say bye too' };

  it('steer: a tellRun while the session works reaches it once, in one more turn of the same session', () => {
    const where = world();
    return serving(where, async call => {
      const { specs, go } = during(where, () => call(engine.tellRun, told), [greet, [start('a'), reply(push, pull)]]);
      const done = await go(flow);
      expect(done.status).toBe('done');
      expect(specs).toHaveLength(2);
      expect(specs[1]!.resume?.id).toBe('a');
      expect(specs[1]!.prompt).toBe(
        '## New since you last looked\n\n@teller: say bye too\n\nTake this into account. Your earlier tool calls are dropped, so make all of them again.'
      );
    });
  });

  it('steer: drops the calls of the turn before the steering and keeps only the corrected set', () => {
    const where = world();
    return serving(where, async call => {
      const asked = [start('a'), wrote('hello.txt', 'hello\n'), reply({ kind: 'ask', question: 'Hello or hi?' })];
      const { go } = during(where, () => call(engine.tellRun, told), [asked, [start('a'), reply(push, pull)]]);
      expect(await go(flow)).toMatchObject({ status: 'done' });
    });
  });

  it('steers a session with a tellRun only and keeps a comment of the same session to answer the try', () => {
    const where = world();
    return serving(where, async call => {
      const asks = [start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })];
      const both = async () => {
        await call(engine.tellRun, { id: 'run-7', text: 'wave as well' });
        say(where, comment(7, 'ana', true, '/agent say bye too', later(1)));
        await takeStarts(where, services(where, []).run, small);
      };
      const { specs, go } = during(where, both, [asks, asks, greet]);
      const done = await go(flow);
      expect(done).toMatchObject({ status: 'done', answers: [{ question: 'Hello or hi?', answer: 'say bye too' }] });
      expect(specs.map(s => s.prompt.split('\n\n')[1])).toEqual([
        expect.anything(),
        '@teller: wave as well',
        expect.anything(),
      ]);
      expect(specs[2]!.prompt.startsWith('say bye too')).toBe(true);
    });
  });

  it('queue: a tellRun between sessions is in the next session of the step, once', () => {
    const where = world();
    return serving(where, async call => {
      const { specs, run } = services(where, [greet]);
      await run(Effect.flatMap(Store, s => s.put(begun())));
      await call(engine.tellRun, told);
      expect(await run(driveStored(flow, begun(), small))).toMatchObject({ status: 'done' });
      expect(specs).toHaveLength(1);
      expect(specs[0]!.prompt).toContain('say bye too');
    });
  });

  it('cancel: endSession cuts the working session and a tellRun goes on in the same session with it', () => {
    const where = world();
    return serving(where, async call => {
      const ended = during(where, () => call(engine.endSession, { id: 'run-7', why: 'enough' }), [], true);
      expect(await ended.go(flow)).toMatchObject({ status: 'waiting', sessions: { implement: { id: 'a' } } });
      const { specs, run } = services(where, [greet]);
      await call(engine.tellRun, told);
      await run(syncIssue(small, { issue: 7, marked: true }));
      expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toMatchObject({ status: 'done' });
      expect(specs).toHaveLength(1);
      expect(specs[0]!.resume?.id).toBe('a');
      expect(specs[0]!.prompt.startsWith('say bye too')).toBe(true);
    });
  });

  it('stop: a stopRun while the session works stops the run', () => {
    const where = world();
    return serving(where, async call => {
      const stopping = during(where, () => call(engine.stopRun, { id: 'run-7', why: 'not needed' }), [], true);
      expect(await stopping.go(flow)).toMatchObject({ status: 'stopped', reason: 'not needed' });
    });
  });

  it('takes a call queued before the run read past it, by its id', () => {
    const where = world();
    return serving(where, async call => {
      const { run } = services(where, []);
      await run(Effect.flatMap(Store, s => s.put(begun())));
      await call(engine.stopRun, { id: 'run-7', why: 'late but taken' });
      const stopped = await run(driveStored(flow, begun(), small));
      expect(stopped).toMatchObject({ status: 'stopped', reason: 'late but taken' });
    });
  });

  it('stops a run whose last step passes after a stop was acknowledged', () => {
    const where = world();
    const script = { ...flow, steps: [{ name: 'work', does: { run: 'sleep 2', tools: [] }, checks: [], tries: 1 }] };
    const graph = { ...small, workflows: { issue: script } };
    return serving(
      where,
      async call => {
        const { run } = services(where, []);
        const driven = run(driveStored(script, { ...begun(), step: 'work' }, graph));
        await vi.waitFor(async () => expect(await run(Effect.flatMap(Store, s => s.get('run-7')))).toBeDefined(), {
          timeout: 5_000,
        });
        expect(await call(engine.stopRun, { id: 'run-7', why: 'not needed' })).toMatchObject({ status: 'running' });
        expect(await driven).toMatchObject({ status: 'stopped', reason: 'not needed' });
      },
      graph
    );
  });

  const scanWithIntake = async (
    where: ReturnType<typeof world>,
    run: ReturnType<typeof services>['run'],
    g: Parameters<typeof takeStarts>[2]
  ) => {
    await takeStarts(where, run, g);
    return run(scanIssuesAndRunningRuns(g));
  };
  const assigned = { ...small, workflows: { issue: { ...flow, on: { issues: { label: 'agentgraph' } } } } };
  const labelled = (actor: string, trusted: boolean, kind: 'label' | 'unlabel', at: string): Event => ({
    id: `${kind}-${at}`,
    bot: false,
    issue: 7,
    kind,
    actor,
    trusted,
    at,
    label: 'agentgraph',
  });

  it("begins a run on a maintainer's agentgraph label, not on an outsider's, and stops it when the label is removed", async () => {
    const where = world();
    say(where, labelled('mallory', false, 'label', '2026-10-16T00:00:01.000Z'));
    const { specs, run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    expect(await syncWithStarts(where, run, assigned)).toEqual([]);
    say(where, labelled('morgan', true, 'label', '2026-10-16T00:00:02.000Z'));
    const [asked] = await syncWithStarts(where, run, assigned);
    expect(asked).toMatchObject({ subject: { id: '7' }, status: 'waiting' });
    expect(specs).toHaveLength(1);
    say(where, labelled('mallory', false, 'unlabel', later(1)));
    expect(await syncWithStarts(where, run, assigned)).toEqual([]);
    say(where, labelled('morgan', true, 'unlabel', later(2)));
    const [stopped] = await syncWithStarts(where, run, assigned);
    expect(stopped).toMatchObject({ id: asked!.id, status: 'stopped', reason: 'the agentgraph label was removed' });
    expect(readFileSync(issuePath(where.tracker, 7, 'reactions'), 'utf8')).toBe('eyes #7\n');
    expect(findStatus(where.tracker, 7)).toBe('stopped');
  });

  it('begins on one issue only where the latest agentgraph label came from a maintainer', async () => {
    const where = world();
    say(where, labelled('morgan', true, 'label', '2026-10-16T00:00:01.000Z'));
    say(where, labelled('mallory', false, 'unlabel', '2026-10-16T00:00:02.000Z'));
    say(where, labelled('mallory', false, 'label', '2026-10-16T00:00:03.000Z'));
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    expect(await syncWithStarts(where, run, assigned, { issue: 7, marked: true })).toEqual([]);
    say(where, labelled('morgan', true, 'label', '2026-10-16T00:00:04.000Z'));
    expect((await syncWithStarts(where, run, assigned, { issue: 7, marked: true })).map(r => r.status)).toEqual([
      'waiting',
    ]);
  });

  const ready = {
    ...small,
    workflows: { issue: { ...flow, on: { issue_comment: {}, issues: { label: 'agent:ready' } } } },
  };
  const marked = (actor: string, trusted: boolean, at: string): Event => ({
    id: `label-${at}`,
    bot: false,
    issue: 7,
    kind: 'label',
    actor,
    trusted,
    at,
    label: 'agent:ready',
  });

  it("starts a mention workflow on a maintainer's agent:ready, never on a bot's or an outsider's, and once per issue", async () => {
    const where = world();
    writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
    const { specs, run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    expect(await scanWithIntake(where, run, ready)).toEqual([]);
    say(where, marked('stx-agentgraph[bot]', false, '2026-10-16T00:00:01.000Z'));
    say(where, marked('mallory', false, '2026-10-16T00:00:02.000Z'));
    expect(await scanWithIntake(where, run, ready)).toEqual([]);
    say(where, marked('morgan', true, '2026-10-16T00:00:03.000Z'));
    const [asked] = await scanWithIntake(where, run, ready);
    expect(asked).toMatchObject({ subject: { id: '7' }, workflow: 'issue', status: 'waiting' });
    expect(specs).toHaveLength(1);
    await run(Effect.flatMap(Store, s => s.put({ ...asked!, status: 'done', ended: later(3) })));
    say(where, { ...marked('morgan', true, later(1)), kind: 'unlabel' });
    say(where, marked('morgan', true, later(2)));
    expect(await scanWithIntake(where, run, ready)).toEqual([]);
    expect(specs).toHaveLength(1);
  });

  it('starts a new run when the ready label comes back after the run ended', async () => {
    const where = world();
    writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
    const asks = [start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })];
    const { specs, run } = services(where, [asks, asks]);
    say(where, marked('morgan', true, '2026-10-16T00:00:03.000Z'));
    const [asked] = await scanWithIntake(where, run, ready);
    await run(Effect.flatMap(Store, s => s.put({ ...asked!, status: 'done', ended: later(1) })));
    say(where, { ...marked('morgan', true, later(2)), kind: 'unlabel' });
    say(where, marked('morgan', true, later(3)));
    const [again] = await scanWithIntake(where, run, ready);
    expect(again).toMatchObject({ workflow: 'issue', status: 'waiting' });
    expect(again!.id).not.toBe(asked!.id);
    expect(specs).toHaveLength(2);
  });

  it('starts a run when an issue that still has the ready label is reopened', async () => {
    const where = world();
    writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
    const asks = [start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })];
    const { specs, run } = services(where, [asks, asks]);
    say(where, marked('morgan', true, '2026-10-16T00:00:03.000Z'));
    const [asked] = await scanWithIntake(where, run, ready);
    const now = () => new Date().toISOString();
    say(where, { issue: 7, kind: 'closed', actor: 'morgan', trusted: true, at: now() });
    expect(await syncWithStarts(where, run, ready, { issue: 7, marked: true })).toMatchObject([
      { id: asked!.id, status: 'stopped', reason: 'closed' },
    ]);
    say(where, { ...marked('mallory', false, now()), kind: 'reopened' });
    expect(await syncWithStarts(where, run, ready, { issue: 7, marked: true })).toEqual([]);
    await new Promise(r => setTimeout(r, 1000));
    say(where, { ...marked('morgan', true, now()), kind: 'reopened' });
    const [again] = await syncWithStarts(where, run, ready, { issue: 7, marked: true });
    expect(again).toMatchObject({ workflow: 'issue', status: 'waiting' });
    expect(again!.id).not.toBe(asked!.id);
    expect(specs).toHaveLength(2);
  });

  it('starts no run on a label added while the run was live, and one on a label added after it ended', async () => {
    const where = world();
    writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
    const asks = [start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })];
    const { specs, run } = services(where, [asks, asks]);
    say(where, marked('morgan', true, '2026-10-16T00:00:03.000Z'));
    const [asked] = await scanWithIntake(where, run, ready);
    say(where, { ...marked('morgan', true, '2099-01-01T00:00:01Z'), id: 'during' });
    await run(Effect.flatMap(Store, s => s.put({ ...asked!, status: 'stopped', ended: '2099-01-01T00:00:01.900Z' })));
    expect(await scanWithIntake(where, run, ready)).toEqual([]);
    say(where, { ...marked('morgan', true, '2099-01-01T00:00:02Z'), kind: 'unlabel' });
    say(where, { ...marked('morgan', true, '2099-01-01T00:00:03Z'), id: 'after' });
    const [again] = await scanWithIntake(where, run, ready);
    expect(again).toMatchObject({ workflow: 'issue', status: 'waiting' });
    expect(specs).toHaveLength(2);
  });

  it('lends no trust from a reopen to a trigger label someone else added in the same second', async () => {
    const where = world();
    writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
    const { specs, run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    say(where, { ...marked('morgan', true, later(1)), id: 'reopen', kind: 'reopened' });
    say(where, marked('mallory', false, later(1)));
    expect(await syncWithStarts(where, run, ready, { issue: 7, marked: true })).toEqual([]);
    expect(specs).toEqual([]);
  });

  it('starts every workflow whose trigger label is on a reopened issue', async () => {
    const where = world();
    writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
    const asks = [start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })];
    const { specs, run } = services(where, [asks, asks]);
    const workflows = Object.fromEntries(
      ['build', 'review'].map(name => [name, { ...flow, name, on: { issues: { label: name } } }])
    );
    for (const label of ['build', 'review'])
      say(where, { ...marked('morgan', true, later(1)), id: `reopen-${label}`, kind: 'reopened', label });
    const both = { ...small, workflows };
    const started = await syncWithStarts(where, run, both, { issue: 7, marked: true });
    expect(started.map(r => r.workflow).toSorted()).toEqual(['build', 'review']);
    expect(specs).toHaveLength(2);
  });

  it('starts every workflow on the same trigger label from one label event', async () => {
    const where = world();
    writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
    const asks = [start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })];
    const { specs, run } = services(where, [asks, asks]);
    const workflows = Object.fromEntries(
      ['build', 'review'].map(name => [name, { ...flow, name, on: { issues: { label: 'go' } } }])
    );
    say(where, { ...marked('morgan', true, later(1)), id: 'label-go', kind: 'label', label: 'go' });
    const started = await syncWithStarts(where, run, { ...small, workflows }, { issue: 7, marked: true });
    expect(started.map(r => r.workflow).toSorted()).toEqual(['build', 'review']);
    expect(specs).toHaveLength(2);
  });

  it('goes on with a parked run at its step when the ready label is removed and added again', async () => {
    const where = world();
    writeIssueAt(issuePath(where.tracker, 7, 'events.jsonl'), '');
    const steps = [flow.steps[0]!, { ...flow.steps[0]!, name: 'polish' }];
    const two = { ...ready, workflows: { issue: { ...ready.workflows.issue, steps } } };
    const { specs, run } = services(where, [[start('b'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    const answers = [{ question: 'Which greeting?', answer: 'hi' }];
    const parked = {
      ...begin(two.workflows.issue, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
      definition: two.definition!,
      step: 'polish',
      status: 'waiting' as const,
      waiting: { on: 'engine' as const },
      retried: true as const,
      answers,
    };
    await run(Effect.flatMap(Store, s => s.put(parked)));
    say(where, { ...marked('morgan', true, later(1)), kind: 'unlabel' });
    expect(await syncWithStarts(where, run, two, { issue: 7, marked: true })).toMatchObject([
      { id: 'run-7', status: 'stopped', retried: true },
    ]);
    say(where, marked('morgan', true, later(2)));
    const [resumed] = await syncWithStarts(where, run, two, { issue: 7, marked: true });
    expect(resumed).toMatchObject({ step: 'polish', status: 'waiting', answers });
    expect(resumed!.id).not.toBe('run-7');
    expect(specs).toHaveLength(1);
  });

  it('still starts a mention workflow on /agent when it also starts on a label', async () => {
    const where = world();
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    expect((await scanWithIntake(where, run, ready)).map(r => [readIssueNumber(r.subject), r.status])).toEqual([
      [7, 'waiting'],
    ]);
  });

  it('looks past a merged pull request GitHub refuses to show', async () => {
    const where = world();
    writeIssueAt(issuePath(where.tracker, 8), '---\ntitle: Merged\nstate: merged\nauthor: morgan\nlabels: []\n---\n');
    say(where, { issue: 8, kind: 'merged', actor: 'morgan', trusted: true, at: '2026-10-16T00:00:01.000Z' });
    const tracker = Layer.effect(
      Subjects,
      Effect.map(Subjects, f => ({
        ...f,
        read: subject =>
          readIssueNumber(subject) === 8
            ? Effect.fail(new TrackerError({ status: 404, message: 'Not Found' }))
            : f.read(subject),
      }))
    ).pipe(Layer.provideMerge(makeFolderLayer(where.tracker)));
    const session = replaySession([[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    const layer = Layer.mergeAll(tracker, fileStore(where.data), hostSandbox(where.origin), session);
    await takeStarts(where, services(where, []).run, ready);
    const runs = await Effect.runPromise(scanIssuesAndRunningRuns(ready).pipe(Effect.provide(layer)));
    expect(runs.map(r => [readIssueNumber(r.subject), r.status])).toEqual([[7, 'waiting']]);
  });

  it('asks once after two tries, in one new comment that mentions who spoke', async () => {
    const where = world();
    const { run } = services(where, [
      [start('a'), wrote('hello.txt', 'TODO\n'), reply(push, pull)],
      [start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })],
    ]);
    const asked = await run(driveStored(flow, begun(), small));
    const issue = await run(readSubject(7));
    expect(asked).toMatchObject({ status: 'waiting', tries: 1 });
    expect(findStatus(where.tracker, 7)).toBe('needs-answer');
    expect(bodies(issue)).toEqual(['/agent', `@morgan Hello or hi?\n\n${replyHint}`]);
  });

  it.each([false, true])('uses every check retry before asking a human (fixed: %s)', async fixed => {
    const where = world();
    const findings = '{"at":"hello.txt:1","why":"TODO remains"}';
    const checked = {
      ...small,
      checks: {
        ...small.checks,
        types: { ...small.checks.types!, run: `if grep -q TODO hello.txt; then echo '${findings}'; exit 1; fi` },
      },
    };
    const typed = {
      ...flow,
      steps: [{ name: 'implement', does: { agent: 'implementor' }, checks: ['types'], tries: 3 }],
    };
    const { specs, run } = services(where, [
      [start('a'), wrote('hello.txt', 'TODO\n'), reply(push, pull)],
      [start('a'), reply(push, pull)],
      [start('a'), ...(fixed ? [wrote('hello.txt', 'hello\n')] : []), reply(push, pull)],
    ]);
    const done = await run(
      driveStored(typed, begin(typed, { id: 'run-7', subject: makeIssueSubject(7), started: fresh().started }), checked)
    );
    expect(specs).toHaveLength(3);
    expect(specs[2]!.prompt).toContain(findings);
    expect(done).toMatchObject({ status: fixed ? 'done' : 'waiting', tries: fixed ? 2 : 3 });
    const issue = bodies(await run(readSubject(7)));
    expect(issue.join('\n')).not.toContain(findings);
    if (!fixed) {
      expect(done.reason).toBe(
        'implement failed after 3 tries (checks: types).\n\ntypes: hello.txt:1: TODO remains\n\nHow should I proceed?'
      );
    }
    expect(issue.filter(b => b.startsWith('@morgan implement failed after'))).toHaveLength(fixed ? 0 : 1);
    const outcomes = readTrace(where.data, 'run-7').flatMap(t => ('outcome' in t ? [t.outcome.kind] : []));
    expect(outcomes).toEqual(['failed', 'failed', fixed ? 'pass' : 'failed']);
  });

  it('opens a step that can send the change back on the whole diff of the branch', async () => {
    const where = world();
    const reviewed = {
      ...flow,
      steps: [
        { name: 'implement', does: { agent: 'implementor' }, checks: [], tries: 1 },
        { name: 'review', does: { agent: 'reviewer' }, checks: [], tries: 1, back: { to: 'implement', until: 'done' } },
      ],
    };
    const { specs, run } = services(where, [
      [start('a'), wrote('hello.txt', 'hello\n'), reply(push, pull)],
      [start('r'), reply({ kind: 'comment', body: 'Fine.' })],
    ]);
    await run(
      driveStored(
        reviewed,
        begin(reviewed, { id: 'run-7', subject: makeIssueSubject(7), started: '2026-10-16T00:00:01.000Z' }),
        small
      )
    );
    expect(specs[0]!.prompt).not.toContain('## The change on the branch');
    expect(specs[1]!.prompt).toMatch(/## The change on the branch\n\n````diff\n[\s\S]*\+hello\n````/);
  });

  it('says nothing on the issue while a run without a branch works through its steps', async () => {
    const where = world();
    const { branch: _branch, ...base } = flow;
    const unbranched = {
      ...base,
      steps: [
        { name: 'implement', does: { agent: 'implementor' }, checks: [], tries: 1 },
        { name: 'review', does: { agent: 'reviewer' }, checks: [], tries: 1 },
      ],
    };
    const { run } = services(where, [
      [start('a'), reply()],
      [start('r'), reply()],
    ]);
    await run(driveStored(unbranched, begun(), { ...small, workflows: { issue: unbranched } }));
    expect(bodies(await run(readSubject(7)))).toEqual(['/agent']);
    expect(findStatus(where.tracker, 7)).toBe('done');
  });

  it('tells a waiting run how to be answered under its question', async () => {
    const where = world();
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    await run(driveStored(flow, begun(), small));
    const issue = bodies(await run(readSubject(7)));
    expect(issue.filter(b => b.includes(replyHint))).toEqual([`@morgan Hello or hi?\n\n${replyHint}`]);
  });

  it('names the last typed caller in the question', async () => {
    const where = world();
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    const at = new Date().toISOString();
    const source = { origin: 'cli', actor: 'ana', trusted: true };
    const call = { id: 'call-ana', verb: 'start', workflow: 'issue', issue: 7, at, input: { text: 'Hi' }, source };
    await run(
      Effect.flatMap(Store, s => Effect.andThen(s.put(begun()), s.trace('run-7', { at, step: 'implement', call })))
    );
    await run(driveStored(flow, begun(), small));
    const issue = bodies(await run(readSubject(7)));
    expect(issue.filter(b => b.includes(replyHint))).toEqual([`@ana Hello or hi?\n\n${replyHint}`]);
  });

  it('writes the question it posts to the run trace', async () => {
    const where = world();
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    await run(driveStored(flow, begun(), small));
    const posted = readTrace(where.data, 'run-7').flatMap(t =>
      'applied' in t && t.applied.proposal.kind === 'comment'
        ? [[t.applied.proposal.body, t.applied.issue, t.applied.ok]]
        : []
    );
    expect(posted).toContainEqual([`@morgan Hello or hi?\n\n${replyHint}`, 7, true]);
  });

  it('posts the question as the author the folder tracker writes as', async () => {
    const where = world();
    const { run } = services(
      where,
      [[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]],
      undefined,
      'keeper'
    );
    await run(driveStored(flow, begun(), small));
    const asked = (await run(readSubject(7))).events.find(m => m.comment?.body.includes(replyHint));
    expect(asked?.comment?.author).toBe('keeper');
  });

  it('finds the pull request of a branch template that names the parent issue', async () => {
    const where = world();
    writeIssueAt(
      issuePath(where.tracker, 7),
      '---\ntitle: Child\nstate: open\nauthor: morgan\nparent: 3\n---\n\nhello\n'
    );
    writeIssueAt(
      issuePath(where.tracker, 8),
      '---\ntitle: Add hello\nstate: open\nauthor: agentgraph[bot]\n---\n\nCloses #7\n'
    );
    writeIssueAt(
      issuePath(where.tracker, 8, 'pull.json'),
      JSON.stringify({ branch: 'agentgraph/3-7', base: 'main', head: 'x', baseSha: 'b1' })
    );
    const graph = { ...small, workflows: { issue: { ...flow, branch: 'agentgraph/{parent}-{issue}' } } };
    const { run } = services(where, []);
    await run(writeRun(graph, { ...begun(), status: 'waiting' }));
    expect(findStatus(where.tracker, 7)).toBe('needs-review');
  });

  it('asks the next question in a new comment after an answer', async () => {
    const where = world();
    const { run } = services(where, [[start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })]]);
    await run(driveStored(flow, begun(), small));
    where.human('/agent hi', new Date().toISOString());
    const next = services(where, [[start('a'), reply({ kind: 'ask', question: 'Hi with a dot?' })]]);
    await syncWithStarts(where, next.run, small, { issue: 7 });
    expect(bodies(await run(readSubject(7)))).toEqual([
      '/agent',
      `@morgan Hello or hi?\n\n${replyHint}`,
      '/agent hi',
      `@morgan Hi with a dot?\n\n${replyHint}`,
    ]);
  });

  it('lets an agent answer a review comment by the id its context shows, on the pull request', async () => {
    const where = world();
    pullRequest(where);
    const at = '2026-10-16T00:00:03.000Z';
    const line = { id: 'r1', author: 'morgan', body: 'why hello?', at, path: 'hello.txt', line: 1 };
    say(where, { ...comment(8, 'morgan', true, 'why hello?', at), comment: line });
    const { specs, run } = services(where, [[start('a'), reply({ kind: 'comment', body: 'Asked for.', under: 'r1' })]]);
    await run(driveStored(flow, { ...begun(), replyTo: [{ issue: 7 }] }, small));
    expect(specs[0]!.prompt).toContain('@morgan on hello.txt:1, id r1: why hello?');
    const pr = (await run(readSubject(8))).events.flatMap(m => m.comment ?? []);
    expect(pr.filter(c => c.author === 'agentgraph[bot]').map(c => [c.body, c.under, c.path])).toEqual([
      ['Asked for.', 'r1', 'hello.txt'],
    ]);
  });

  it('replies on the pull request that holds the thread when the run has no branch', async () => {
    const where = world();
    pullRequest(where);
    const at = '2026-10-16T00:00:03.000Z';
    const line = {
      id: 'r1',
      author: 'morgan',
      body: '/agent question only why hello?',
      at,
      path: 'hello.txt',
      line: 1,
    };
    say(where, { ...comment(8, 'morgan', true, line.body, at), comment: line });
    const { branch: _branch, ...unbranched } = flow;
    const { run } = services(where, [[start('a'), reply({ kind: 'comment', body: 'Asked for.', under: 'r1' })]]);
    const replyTo = [{ issue: 8, under: 'r1' }];
    const done = await run(
      driveStored(unbranched, { ...begun(), replyTo }, { ...small, workflows: { issue: unbranched } })
    );
    const pr = (await run(readSubject(8))).events.flatMap(m => m.comment ?? []);
    expect(done.status).toBe('done');
    expect(pr.filter(c => c.author === 'agentgraph[bot]').map(c => [c.body, c.under])).toEqual([['Asked for.', 'r1']]);
  });

  it('replies under the thread root on the pull request when the run has no branch and was woken by a reply', async () => {
    const where = world();
    pullRequest(where);
    const at = '2026-10-16T00:00:03.000Z';
    const root = { id: 'r1', author: 'morgan', body: 'why hello?', at, path: 'hello.txt', line: 1 };
    const answer = { ...root, id: 'r2', body: '/agent question only', under: 'r1' };
    say(where, { ...comment(8, 'morgan', true, root.body, at), comment: root });
    say(where, { ...comment(8, 'morgan', true, answer.body, at), comment: answer });
    const { branch: _branch, ...unbranched } = flow;
    const { run } = services(where, [[start('a'), reply({ kind: 'comment', body: 'Asked for.', under: 'r1' })]]);
    const replyTo = [{ issue: 8, under: 'r2' }];
    const done = await run(
      driveStored(unbranched, { ...begun(), replyTo }, { ...small, workflows: { issue: unbranched } })
    );
    const pr = (await run(readSubject(8))).events.flatMap(m => m.comment ?? []);
    expect(done.status).toBe('done');
    expect(pr.filter(c => c.author === 'agentgraph[bot]').map(c => [c.body, c.under])).toEqual([['Asked for.', 'r1']]);
  });

  it('asks on the pull request once there is one, and replies under a review comment', async () => {
    const where = world();
    pullRequest(where);
    const { run } = services(where, [
      [start('a'), reply({ kind: 'ask', question: 'Hello or hi?' })],
      [start('a'), reply({ kind: 'ask', question: 'And bye?' })],
      [start('a'), reply({ kind: 'comment', body: 'Said bye.' })],
    ]);
    const at = () => new Date(Date.now() + 1).toISOString();
    let review = comment(8, 'morgan', true, '/agent yes, bye too', '');
    const intake = Effect.promise(() => takeStarts(where, run, small));
    const [again, done] = await run(
      Effect.gen(function* () {
        yield* driveStored(flow, begun(), small);
        say(where, comment(8, 'morgan', true, '/agent hello', at()));
        const [again] = yield* Effect.andThen(intake, syncIssue(small, { issue: 7 }));
        const now = at();
        review = { ...review, at: now, comment: { ...review.comment!, at: now, id: 'r2' } };
        say(where, { ...review, comment: { ...review.comment!, path: 'hello.txt', line: 1 } });
        const [done] = yield* Effect.andThen(intake, syncIssue(small, { issue: 7 }));
        return [again, done];
      })
    );
    expect(again).toMatchObject({ status: 'waiting', replyTo: [{ issue: 8 }] });
    expect(done).toMatchObject({ status: 'done', replyTo: [{ issue: 8 }] });
    const pr = (await run(readSubject(8))).events.flatMap(m => m.comment ?? []);
    expect(pr.filter(c => c.author === 'agentgraph[bot]').map(c => [c.body.split('\n')[0], c.under, c.path])).toEqual([
      ['@morgan Hello or hi?', undefined, undefined],
      ['@morgan And bye?', undefined, undefined],
      ['Said bye.', 'r2', 'hello.txt'],
    ]);
    expect(readFileSync(issuePath(where.tracker, 8), 'utf8')).toMatch(
      /\n---\n\n<!-- agentgraph status -->\n> ※ Done\n\n<details><summary>Runs<\/summary>\n\n[^]*\| issue \| implement \| done \| \$0\.00 of \$10 \|[^]*<!-- end agentgraph status -->\n\nCloses #7\n/
    );
    expect(readFileSync(issuePath(where.tracker, 7), 'utf8')).not.toContain('agentgraph status');
    expect(bodies(await run(readSubject(7)))).toEqual(['/agent']);
  });
});
