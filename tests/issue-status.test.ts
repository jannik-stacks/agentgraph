import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { getSha } from '../src/hash.ts';
import { describe, expect, it, onTestFinished } from 'vitest';
import { type StatusTracker, runThreadNotices, writeIssueStatus, writeWantedLabels } from '../src/plugins/status.ts';
import {
  readThreadLedger,
  takeThreadDelivery,
  writeThreadAttempt,
  writeThreadRejected,
  writeThreadTargets,
} from '../src/plugins/thread-ledger.ts';
import { makePluginFiles } from '../src/plugin.ts';
import { engine, type RunView } from '../src/requests.ts';
import { loginRejected } from '../src/schemas.ts';
import { TrackerError } from '../src/subjects.ts';
import { folder } from '../examples/plugins/trackers/folder.ts';
import { fakeCall, issuePath, makeIssueSubject, makeRun, makeTestHookContext } from './kit.ts';
import { world } from './world.ts';
import { writeReplyTarget } from '../src/plugins/replies.ts';

type View = typeof RunView.Type;

const view = (id: string, more: Partial<View> = {}) =>
  ({
    ...makeRun({ id, subject: makeIssueSubject(7), started: id }),
    instance: 'app',
    steps: ['triage'],
    ...more,
  }) as View;

const issue = { number: 7, title: 't', body: '', state: 'open', labels: [], author: 'ana', url: 'u', events: [] };

const fake = (runs: () => View[], more: Partial<StatusTracker> = {}, calls: unknown[] = []) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentgraph-issue-status-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const sent: unknown[] = [];
  const tracker: StatusTracker = {
    read: () => Effect.succeed(issue as never),
    find: () => Effect.succeed([]),
    setStatus: (_, { to }) => Effect.sync(() => void sent.push(['status', to])),
    setHeader: (n, { runs }) => Effect.sync(() => void sent.push(['header', n, runs?.map(r => r.id)])),
    write: (_, p) => Effect.sync(() => void sent.push(['comment', 'body' in p ? p.body : p])),
    ...more,
  };
  const call = (async (request: unknown) => {
    if (request === engine.readInstances)
      return [{ name: 'app', repo: 'o/r', every: 1, data: dir, on: {}, tracker: { plugin: 'folder' } }];
    if (request === engine.listRuns) return runs();
    if (request === engine.listCalls) return calls;
    return { at: '' };
  }) as never;
  const write = (run: View, plugin = 'folder') =>
    writeIssueStatus({ run }, { plugin, call, log: () => {}, open: () => tracker, files: { dir }, settings: {} });
  return { sent, write, dir, tracker };
};

describe('writeIssueStatus', () => {
  it('writes status only through the saved source and excludes a same-number foreign run', async () => {
    const saved = view('saved', {
      subject: { plugin: 'github', id: '7' },
      status: 'waiting',
    });
    const foreign = view('foreign', { status: 'running' });
    const other = fake(() => [saved, foreign]);
    const owner = fake(() => [saved, foreign]);
    await other.write(saved);
    await owner.write(saved, 'github');
    expect(other.sent).toEqual([]);
    expect(owner.sent).toContainEqual(['status', 'needs-answer']);
    expect(owner.sent).toContainEqual(['header', 7, ['saved']]);
  });
  it.each([true, false])(
    'delivers source notices after capture while another hook remains pending (reply present: %s)',
    async present => {
      const ended = view('pending-status', {
        status: 'stopped',
        ended: '2026-10-16T00:00:04.000Z',
        pendingStatus: true,
        ...(present && { replyTo: [{ issue: 8, id: 'remark' }] }),
      });
      const state = fake(() => [ended]);
      await writeReplyTarget(state.dir, { issue: 8, comment: { id: 'remark', under: 'line' } });
      await writeThreadTargets(state.dir, ended.id, [{ issue: 8, id: 'remark', under: 'line' }]);
      await runThreadNotices(state.dir, 'app', state.tracker, (async () => ({ run: ended })) as never);
      expect(state.sent.filter(s => (s as unknown[])[0] === 'comment')).toHaveLength(0);
      await state.write(ended);
      await runThreadNotices(state.dir, 'app', state.tracker, (async () => ({ run: ended })) as never);
      expect(state.sent.filter(s => (s as unknown[])[0] === 'comment')).toHaveLength(1);
    }
  );
  it('keeps an accepted thread when a later move carrying the same comment is refused', async () => {
    const ended = view('two-moves', { status: 'stopped' });
    const state = fake(() => [ended]);
    await writeThreadTargets(state.dir, ended.id, [{ issue: 8, id: 'line', under: 'line', trigger: 'first' }]);
    await writeThreadTargets(state.dir, ended.id, [{ issue: 8, id: 'line', under: 'line', trigger: 'second' }]);
    await writeThreadRejected(state.dir, ended.id, 'second');
    const call = (async (request: unknown) =>
      request === engine.listCalls ? [{ id: 'first', source: { origin: 'folder' } }] : { run: ended }) as never;
    await runThreadNotices(state.dir, 'app', state.tracker, call);
    expect(state.sent.filter(s => (s as unknown[])[0] === 'comment')).toHaveLength(1);
    expect((await readThreadLedger(state.dir, ended.id)).targets).toHaveLength(2);
  });
  it.each([true, false])('notices a change-request thread only if its move was accepted: %s', async accepted => {
    const ended = view('move-run', { status: 'stopped' });
    const state = fake(() => [ended]);
    await writeThreadTargets(state.dir, ended.id, [{ issue: 8, id: 'line', under: 'line', trigger: 'move-key' }]);
    if (!accepted) await writeThreadRejected(state.dir, ended.id, 'move-key');
    const call = (async (request: unknown) =>
      request === engine.listCalls
        ? accepted
          ? [{ id: 'move-key', source: { origin: 'folder' } }]
          : []
        : { run: ended }) as never;
    await runThreadNotices(state.dir, 'app', state.tracker, call);
    expect(state.sent.filter(s => (s as unknown[])[0] === 'comment')).toHaveLength(accepted ? 1 : 0);
  });
  it('keeps an unresolved move candidate until its call receipt is visible', async () => {
    const ended = view('pending-move', { status: 'stopped' });
    const state = fake(() => [ended]);
    await writeThreadTargets(state.dir, ended.id, [{ issue: 8, id: 'line', under: 'line', trigger: 'move-key' }]);
    let origin: string | undefined;
    const call = (async (request: unknown) =>
      request === engine.listCalls
        ? origin
          ? [{ id: 'move-key', source: { origin } }]
          : []
        : { run: ended }) as never;
    await runThreadNotices(state.dir, 'app', state.tracker, call);
    expect((await readThreadLedger(state.dir, ended.id)).done).toBeUndefined();
    origin = 'other';
    await runThreadNotices(state.dir, 'app', state.tracker, call);
    expect((await readThreadLedger(state.dir, ended.id)).done).toBeUndefined();
    origin = 'folder';
    await runThreadNotices(state.dir, 'app', state.tracker, call);
    expect(state.sent.filter(s => (s as unknown[])[0] === 'comment')).toHaveLength(1);
  });
  it('continues other source queues when a saved target is unavailable', async () => {
    const ended = view('good-run', { status: 'done' });
    const state = fake(() => [ended]);
    await writeThreadTargets(state.dir, 'bad-run', [{ issue: 8, id: 'bad', under: null }]);
    await writeThreadTargets(state.dir, 'good-run', [{ issue: 8, id: 'good', under: 'line' }]);
    const call = (async (_request: unknown, input: { id: string }) => ({ run: { ...ended, id: input.id } })) as never;
    await expect(runThreadNotices(state.dir, 'app', state.tracker, call)).rejects.toThrow('target is missing');
    expect(state.sent.filter(s => (s as unknown[])[0] === 'comment')).toHaveLength(1);
  });
  it('waits for an in-flight reply before deciding a thread was skipped', async () => {
    const ended = view('locked-run', { status: 'done' });
    const state = fake(() => [ended]);
    await writeThreadTargets(state.dir, ended.id, [{ issue: 8, id: 'one', under: 'line' }]);
    const release = await takeThreadDelivery(state.dir, ended.id);
    const polling = runThreadNotices(state.dir, 'app', state.tracker, (async () => ({ run: ended })) as never);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(state.sent).toEqual([]);
    release();
    await polling;
    expect(state.sent.filter(s => (s as unknown[])[0] === 'comment')).toHaveLength(1);
  });
  it('has released the delivery lock when it returns', async () => {
    const ended = view('released-run', { status: 'done' });
    const state = fake(() => [ended]);
    await writeThreadTargets(state.dir, ended.id, [{ issue: 8, id: 'one', under: 'line' }]);
    await runThreadNotices(state.dir, 'app', state.tracker, (async () => ({ run: ended })) as never);
    expect(existsSync(join(state.dir, `thread-delivery-${getSha(ended.id)}.lock`))).toBe(false);
  });
  it('keeps same-named runs in separate source data directories', async () => {
    const ended = view('same-run', { status: 'done' });
    const left = fake(() => [ended]);
    const right = fake(() => [ended]);
    await writeThreadTargets(left.dir, ended.id, [{ issue: 8, id: 'one', under: 'left' }]);
    await writeThreadTargets(right.dir, ended.id, [{ issue: 8, id: 'two', under: 'right' }]);
    const call = (async () => ({ run: ended })) as never;
    await runThreadNotices(left.dir, 'left', left.tracker, call);
    await runThreadNotices(right.dir, 'right', right.tracker, call);
    expect(left.sent.filter(s => (s as unknown[])[0] === 'comment')).toHaveLength(1);
    expect(right.sent.filter(s => (s as unknown[])[0] === 'comment')).toHaveLength(1);
  });
  it('replays a source-owned terminal queue after the notice lands without its receipt', async () => {
    const ended = view('private-run', { status: 'done' });
    const posts = new Map<string, unknown>();
    let crash = true;
    const state = fake(() => [ended], {
      findWrite: (_, __, operation) =>
        Effect.succeed(operation === 'answer-op' ? { proposal: { kind: 'comment' }, ok: true } : undefined),
      write: (_, proposal, link) =>
        Effect.gen(function* () {
          posts.set(link.operation, proposal);
          if (crash) {
            crash = false;
            return yield* Effect.fail(new TrackerError({ message: 'lost receipt' }));
          }
          return undefined;
        }),
    });
    await writeThreadTargets(state.dir, ended.id, [
      { issue: 8, id: 'one', under: 'r1' },
      { issue: 8, id: 'two', under: 'r1' },
      { issue: 8, id: 'three', under: 'r2' },
    ]);
    await writeThreadAttempt(state.dir, ended.id, { issue: 8, under: 'r1', operation: 'answer-op' });
    const call = (async () => ({ run: ended })) as never;
    await expect(runThreadNotices(state.dir, 'app', state.tracker, call)).rejects.toThrow('lost receipt');
    await runThreadNotices(state.dir, 'app', state.tracker, call);
    await runThreadNotices(state.dir, 'app', state.tracker, call);
    expect([...posts.values()]).toEqual([
      { kind: 'comment', under: 'r2', body: 'This run ended without answering this thread.' },
    ]);
  });
  it.each(['done', 'stopped'] as const)(
    'notices skipped threads once after %s, including a lost receipt',
    async status => {
      const ended = view('run-7', {
        status,
        pendingReplies: [
          { issue: 8, id: 'answered', answered: true },
          { issue: 8, id: 'same-thread' },
          { issue: 8, id: 'skipped' },
        ],
      });
      const posts = new Map<string, unknown>();
      let failed = false;
      const { write, dir, tracker } = fake(() => [ended], {
        write: (_, proposal, link) =>
          Effect.gen(function* () {
            if (!posts.has(link.operation)) posts.set(link.operation, proposal);
            if (!failed) {
              failed = true;
              return yield* Effect.fail(new TrackerError({ message: 'receipt lost' }));
            }
            return undefined;
          }),
      });
      await writeReplyTarget(dir, { issue: 8, comment: { id: 'answered', under: 'r1' } });
      await writeReplyTarget(dir, { issue: 8, comment: { id: 'same-thread', under: 'r1' } });
      await writeReplyTarget(dir, { issue: 8, comment: { id: 'skipped', under: 'r2' } });
      await write(ended);
      const { pendingReplies: _migrated, ...settled } = ended;
      const call = (async () => ({ run: settled })) as never;
      await expect(runThreadNotices(dir, 'app', tracker, call)).rejects.toThrow('receipt lost');
      await runThreadNotices(dir, 'app', tracker, call);
      expect([...posts.values()]).toEqual([
        { kind: 'comment', under: 'r2', body: expect.stringContaining('without answering this thread') },
      ]);
    }
  );
  it('retries a rejected login notice without duplicating a post and keeps the reason on issue and pull', async () => {
    const stopped = view('run-7', {
      status: 'stopped',
      reason: loginRejected,
      checkout: { branch: 'agentgraph/7', base: 'main' },
    });
    const posts = new Map<string, string>();
    const headers: [number, string][] = [];
    let failed = false;
    const { write } = fake(() => [stopped], {
      find: () =>
        Effect.succeed([{ ...issue, number: 8, pull: { branch: 'agentgraph/7', base: 'main', head: 'h' } }] as never),
      read: n => Effect.succeed({ ...issue, number: n } as never),
      setHeader: (n, { header }) => Effect.sync(() => void headers.push([n, header])),
      write: (_, proposal, link) =>
        Effect.gen(function* () {
          if (!posts.has(link.operation)) posts.set(link.operation, 'body' in proposal ? proposal.body : '');
          if (!failed) {
            failed = true;
            return yield* Effect.fail(new TrackerError({ message: 'receipt lost' }));
          }
          return undefined;
        }),
    });
    await expect(write(stopped)).rejects.toThrow('receipt lost');
    await write(stopped);
    await write(stopped);
    expect([...posts.values()]).toEqual([expect.stringContaining(loginRejected)]);
    expect(headers.filter(([n]) => n === 8).map(([, header]) => header)).toEqual([
      expect.stringContaining(loginRejected),
      expect.stringContaining(loginRejected),
    ]);
    expect(headers.filter(([n]) => n === 7).map(([, header]) => header)).toEqual([
      expect.stringContaining(loginRejected),
      expect.stringContaining(loginRejected),
    ]);
    const unsafe = view('run-8', { status: 'stopped', reason: 'secret from stderr' });
    const other = fake(() => [unsafe]);
    await other.write(unsafe);
    expect(JSON.stringify(other.sent)).not.toContain('secret from stderr');
    expect(other.sent.filter(s => (s as unknown[])[0] === 'comment')).toEqual([]);
  });

  it('finds the merge wait pull by branch and marks it needs-review', async () => {
    const waiting = view('run-7', {
      status: 'waiting',
      step: 'merge',
      checkout: { branch: 'agentgraph/7', base: 'main' },
    });
    const filters: unknown[] = [];
    const { sent, write } = fake(() => [waiting], {
      find: filter =>
        Effect.sync(() => {
          filters.push(filter);
          return [{ ...issue, number: 8, pull: { branch: 'agentgraph/7', base: 'main', head: 'head8' } }] as never;
        }),
      read: n => Effect.succeed({ ...issue, number: n } as never),
    });
    await write(waiting);
    expect(filters).toEqual([{ state: 'open', branch: 'agentgraph/7' }]);
    expect(sent[0]).toEqual(['status', 'needs-review']);
  });

  it.each([
    ['running', undefined, false],
    ['waiting', undefined, false],
    ['waiting', 'Which?', true],
    ['done', undefined, true],
    ['stopped', undefined, true],
  ] as const)('reads the required history for stored status %s, reason %s', async (status, reason, history) => {
    const reads: unknown[] = [];
    const current = view('run-7', { status, ...(reason && { reason }) });
    const { write } = fake(() => [current], {
      read: (n, history) =>
        Effect.sync(() => {
          reads.push([n, history]);
          return issue as never;
        }),
    });
    await write(view('run-7'));
    expect(reads).toEqual([[7, history]]);
  });

  it('fails when the tracker read fails, so the engine asks again', async () => {
    const waiting = view('run-7', { status: 'waiting', step: 'ask', reason: 'Which?' });
    const { sent, write } = fake(() => [waiting], {
      read: () => Effect.fail(new TrackerError({ message: 'tracker down' })),
    });
    await expect(write(waiting)).rejects.toThrow('tracker down');
    expect(sent).toEqual([]);
  });

  it('fails when a header write fails, so the engine asks again', async () => {
    const waiting = view('run-7', { status: 'waiting', step: 'ask', reason: 'Which?' });
    const { write } = fake(() => [waiting], {
      setHeader: () => Effect.fail(new TrackerError({ message: 'tracker down' })),
    });
    await expect(write(waiting)).rejects.toThrow('tracker down');
  });

  it('asks the author of a typed start, not a label set at the same time', async () => {
    const at = '2026-10-16T00:00:01.000Z';
    const said = { id: 'c1', issue: 7, kind: 'comment', actor: 'ana', bot: false, trusted: true, at };
    const read = {
      ...issue,
      events: [
        { ...said, comment: { id: 'c1', author: 'ana', body: '/agent go', at } },
        { id: 'l1', issue: 7, kind: 'label', label: 'x', actor: 'bob', bot: false, trusted: true, at },
      ],
    };
    const start = {
      id: 'call-1',
      verb: 'start',
      workflow: 'issue',
      issue: 7,
      at,
      input: { comment: 'c1' },
      source: { origin: 'comments', actor: 'ana', trusted: true },
    };
    const waiting = view('run-7', { status: 'waiting', step: 'ask', reason: 'Which?' });
    const { sent, write } = fake(() => [waiting], { read: () => Effect.succeed(read as never) }, [start]);
    await write(waiting);
    expect(
      (sent as [string, unknown][]).flatMap(([kind, body]) => (kind === 'comment' ? [String(body).split(' ')[0]] : []))
    ).toEqual(['@ana']);
  });

  it('writes the status of the stored run, not of an older view it was given', async () => {
    const done = view('run-7', { status: 'done', ended: 'z' });
    const { sent, write } = fake(() => [done]);
    await write({ ...done, status: 'running' });
    expect(sent).toEqual([
      ['status', 'done'],
      ['header', 7, ['run-7']],
    ]);
  });

  it('leaves runs of a deleted workflow out of the status and the checkpoints', async () => {
    const { steps: _, ...gone } = view('old', { workflow: 'gone', status: 'waiting', step: 'ask', reason: 'Which?' });
    const done = view('new', { started: 'z', ended: 'z' });
    const { sent, write } = fake(() => [gone, done]);
    await write(done);
    expect(sent).toEqual([
      ['status', 'done'],
      ['header', 7, ['new']],
    ]);
  });

  it('reads the runs under the issue lock, so the last of two finishing runs writes the final status', async () => {
    const a = view('a', { status: 'done', ended: 'a' });
    const b = view('b', { started: 'b' });
    let runs = [a, { ...b, status: 'running' as const }];
    let release = () => {};
    const held = new Promise<void>(resolve => (release = resolve));
    let reads = 0;
    const { sent, write } = fake(() => runs, {
      read: () =>
        Effect.promise(async () => {
          if (reads++ === 0) await held;
          return issue as never;
        }),
    });
    const first = write(a);
    await new Promise(resolve => setTimeout(resolve, 10));
    runs = [a, { ...b, status: 'done', ended: 'b' }];
    const second = write(runs[1]!);
    await new Promise(resolve => setTimeout(resolve, 10));
    release();
    await Promise.all([first, second]);
    expect(sent.filter(s => (s as unknown[])[0] === 'status').at(-1)).toEqual(['status', 'done']);
  });

  it('retries a failed label with the newest wanted status, not the one it read before a newer write', async () => {
    const waiting = view('run-7', { status: 'waiting', step: 'ask', reason: 'Which?' });
    let entered = () => {};
    const blocked = new Promise<void>(resolve => (entered = resolve));
    let release = () => {};
    const held = new Promise<void>(resolve => (release = resolve));
    const shown: string[] = [];
    const { write, dir, tracker } = fake(() => [waiting], {
      setStatus: (_, { to }) =>
        Effect.promise(async () => {
          shown.push(to);
          if (shown.length > 1) return;
          entered();
          await held;
        }),
    });
    const labels = join(dir, 'app');
    mkdirSync(labels);
    writeFileSync(join(labels, 'labels.json'), JSON.stringify({ 7: { wanted: { to: 'working' } } }));
    const hooked = write(waiting);
    await blocked;
    const polled = writeWantedLabels(labels, tracker);
    await new Promise(resolve => setTimeout(resolve, 10));
    release();
    await Promise.all([hooked, polled]);
    const saved = JSON.parse(readFileSync(join(labels, 'labels.json'), 'utf8'));
    expect([shown, saved[7]]).toEqual([['needs-answer'], { shown: 'needs-answer', wanted: { to: 'needs-answer' } }]);
  });
});

describe('the folder status hook', () => {
  it('links the question and the header to the studio of its tracker binding', async () => {
    const where = world();
    const waiting = view('run-7', { status: 'waiting', step: 'ask', reason: 'Which?' });
    const instance = {
      name: 'app',
      repo: 'o/r',
      every: 1,
      data: where.data,
      on: {},
      tracker: { plugin: 'folder', dir: where.tracker },
    };
    const call = fakeCall({
      readInstances: () => [instance],
      listRuns: () => [waiting],
      listCalls: () => [],
      writeTrace: () => ({ at: '' }),
    });
    await folder().on!.status!(
      { run: waiting },
      {
        ...makeTestHookContext(),
        call,
        files: makePluginFiles(where.data, 'folder'),
        tracker: { plugin: 'folder', dir: where.tracker, studio: 'http://studio:5492/' },
      }
    );
    const written =
      readFileSync(issuePath(where.tracker, 7, 'events.jsonl'), 'utf8') +
      readFileSync(issuePath(where.tracker, 7), 'utf8');
    expect(written).toContain('Run: http://studio:5492/runs/run-7');
    expect(written).toContain('[※](http://studio:5492/runs/run-7)');
  });
});
