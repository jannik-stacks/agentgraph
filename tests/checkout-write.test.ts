import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Fiber } from 'effect';
import { expect, it } from 'vitest';
import { getSha } from '../src/hash.ts';
import { makeDispatch, makeHandlers } from '../src/dispatch.ts';
import { writeReplyTarget } from '../src/plugins/replies.ts';
import { readThreadLedger } from '../src/plugins/thread-ledger.ts';
import { makePluginFiles } from '../src/plugin.ts';
import { makeSubjectHandlers } from '../src/plugins/subjects.ts';
import type { Proposal } from '../src/plugins/proposal.ts';
import type { Applied } from '../src/event.ts';
import {
  makeSubjectsLayer,
  runSubjectRequest,
  SettleSubject,
  TrackerError,
  WriteSubject,
  writeSubject,
} from '../src/subjects.ts';
import type { Checkout } from '../src/types.ts';
import { tmp } from './kit.ts';

type Handlers = Parameters<typeof makeSubjectHandlers>[0];
type Write = NonNullable<Handlers['write']>;

const seen = tmp('checkout-seen');
const files = tmp('tracker-files');
const makeWork = (dir = seen): Checkout => ({
  dir,
  base: 'b1',
  git: { GIT_DIR: dir, GIT_WORK_TREE: dir },
  input: '/in',
});
const proposal: Proposal = { kind: 'comment', body: 'hi' };

const makeTracker = (write: Write, more: Handlers = {}) => {
  const handles = makeSubjectHandlers({
    read: () => Effect.die('unused read'),
    write,
    ...more,
  });
  const table = makeHandlers([{ name: 'memo', handles }]);
  const tracker = { plugin: 'memo' };
  return makeSubjectsLayer(
    tracker,
    (subject, operation) =>
      makeDispatch(table, () => ({
        settings: undefined,
        env: {},
        files: makePluginFiles(files, 'memo'),
        log: () => {},
        tracker,
        signal: new AbortController().signal,
      }))('engine', { caller: 'engine', subject, operation }),
    request => Object.hasOwn(handles, request._tag)
  );
};

it('sends the checkout as data and applies the head and published a refused write returns', async () => {
  const work = makeWork();
  let sent: unknown;
  const layer = makeTracker(({ checkout }) => {
    sent = checkout;
    return Effect.succeed({ proposal, ok: false, reason: 'moved', checkout: { head: 'h2', published: 'p2' } });
  });
  const applied = await Effect.runPromise(writeSubject(7, proposal, work).pipe(Effect.provide(layer)));
  expect(sent).toEqual(makeWork());
  expect(applied).toEqual({ proposal, ok: false, reason: 'moved' });
  expect([work.head, work.published]).toEqual(['h2', 'p2']);
});

it('names the volumes a tracker needs when it cannot see the checkout', async () => {
  const layer = makeTracker(() => Effect.succeed({ proposal, ok: true }));
  const failed = await Effect.runPromise(
    Effect.flip(writeSubject(7, proposal, makeWork('/unseen')).pipe(Effect.provide(layer)))
  );
  expect(failed.message).toContain('/unseen');
  expect(failed.message).toContain('volumes');
});

it('refuses a draft that is not a proposal the tracker writes, before the tracker sees it', async () => {
  const seenDrafts: unknown[] = [];
  const layer = makeTracker(payload => (seenDrafts.push(payload), Effect.succeed({ proposal, ok: true })));
  const failed = await Effect.runPromise(
    Effect.flip(writeSubject(7, { kind: 'comment', text: 'hi' }).pipe(Effect.provide(layer)))
  );
  expect(failed.message).toContain('comment is not a proposal this tracker writes');
  expect(seenDrafts).toEqual([]);
});

it('saves a thread reply operation before the source posts it', async () => {
  const dir = makePluginFiles(files, 'memo').dir;
  const seen: unknown[] = [];
  const layer = makeTracker(({ proposal: p }) =>
    Effect.promise(async () => {
      seen.push((await readThreadLedger(dir, 'ledger-run')).attempts);
      return { proposal: p, ok: true };
    })
  );
  await Effect.runPromise(
    runSubjectRequest(SettleSubject, 7, {
      writes: [
        {
          proposal: { kind: 'comment', body: 'Done' },
          on: { issue: 8, under: 'line' },
          answers: '8:c1',
          operation: 'ledger-op',
        },
      ],
      traced: [],
      link: { run: 'ledger-run', step: 'work' },
    }).pipe(Effect.provide(layer))
  );
  expect(seen).toEqual([[{ issue: 8, under: 'line', operation: 'ledger-op' }]]);
});

it('has released the thread delivery lock once a reply settles', async () => {
  const dir = makePluginFiles(files, 'memo').dir;
  const layer = makeTracker(({ proposal: p }) => Effect.succeed({ proposal: p, ok: true }));
  await Effect.runPromise(
    runSubjectRequest(SettleSubject, 7, {
      writes: [{ proposal: { kind: 'comment', body: 'Done' }, on: { issue: 8, under: 'line' }, operation: 'lock-op' }],
      traced: [],
      link: { run: 'lock-run', step: 'work' },
    }).pipe(Effect.provide(layer))
  );
  expect(existsSync(join(dir, `thread-delivery-${getSha('lock-run')}.lock`))).toBe(false);
});

it('renders a refuse draft as the comment it looks up and writes', async () => {
  const comment = { kind: 'comment', body: 'agentgraph did not answer this: busy', under: 'r1' };
  const looked: unknown[] = [];
  const written: unknown[] = [];
  const layer = makeTracker(
    payload => (written.push(payload.proposal), Effect.succeed({ proposal: payload.proposal, ok: true })),
    { findWrite: payload => (looked.push(payload.proposal), Effect.succeed(undefined)) }
  );
  const link = { run: 'run-7', step: 'fix', operation: 'op' };
  await writeReplyTarget(makePluginFiles(files, 'memo').dir, { issue: 7, comment: { id: 'c1', under: 'r1' } });
  const refusal = { kind: 'refuse', why: 'busy', comment: 'c1' };
  const applied = await Effect.runPromise(
    runSubjectRequest(WriteSubject, 7, { proposal: refusal, link }).pipe(Effect.provide(layer))
  );
  expect([looked, written, applied]).toEqual([[comment], [comment], { proposal: comment, ok: true }]);
});

it('refuses to post a refusal when its saved destination is missing', async () => {
  const written: unknown[] = [];
  const layer = makeTracker(payload => (written.push(payload.proposal), Effect.succeed({ proposal, ok: true })));
  const refusal = { kind: 'refuse', why: 'busy', comment: 'missing' };
  const applied = await Effect.runPromise(
    runSubjectRequest(WriteSubject, 7, { proposal: refusal }).pipe(Effect.provide(layer))
  );
  expect([written, applied]).toEqual([[], { proposal: refusal, ok: false, reason: 'reply target is missing' }]);
});

it('applies the returned checkout of a write that settles after an interrupt', async () => {
  const work = makeWork();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const layer = makeTracker(() =>
    Effect.promise(async () => {
      entered.resolve();
      await gate.promise;
      return { proposal, ok: true, checkout: { head: 'h3' } };
    })
  );
  const fiber = Effect.runFork(writeSubject(7, proposal, work).pipe(Effect.provide(layer)));
  await entered.promise;
  const stopped = Effect.runPromise(Fiber.interrupt(fiber));
  gate.resolve();
  await stopped;
  expect(work.head).toBe('h3');
});

it('refuses a checkout in a write a plugin sends', async () => {
  const table = makeHandlers([
    { name: 'memo', handles: makeSubjectHandlers({ write: () => Effect.succeed({ proposal, ok: true }) }) },
    { name: 'hook', handles: {} },
  ]);
  const host = makeDispatch(table, () => ({
    settings: undefined,
    env: {},
    files: makePluginFiles(files, 'memo'),
    log: () => {},
    signal: new AbortController().signal,
  }));
  const binding = { caller: 'hook', subject: { plugin: 'memo', id: '7' }, operation: 'x' };
  await expect(host('hook', binding).call(WriteSubject, { proposal, checkout: makeWork() })).rejects.toThrow(
    'only the engine sends'
  );
});

const link = { run: 'run-7', step: 'fix' };
const pushed = { branch: 'agentgraph/7', base: 'main', published: 'p1', ok: true };
const settle = async (
  writes: (Proposal | { proposal: Proposal; on: { issue: number; under?: string } })[],
  more: Partial<Parameters<typeof runSubjectRequest<typeof SettleSubject>>[2]> = {},
  findWrite?: Handlers['findWrite']
) => {
  const sent: { subject: string; operation: string; proposal: Proposal; mark: string | undefined }[] = [];
  const layer = makeTracker(({ proposal, link }, host) => {
    if ('body' in proposal && proposal.body === 'down') return Effect.fail(new TrackerError({ message: 'down' }));
    sent.push({ subject: host.subject.id, operation: host.operation, proposal, mark: link?.operation });
    return Effect.succeed({ proposal, ok: true });
  }, findWrite && { findWrite });
  const { applied, error } = await Effect.runPromise(
    runSubjectRequest(SettleSubject, 7, {
      writes: writes.map((w, i) => ({ ...('on' in w ? w : { proposal: w }), operation: `op${i}` })),
      traced: [],
      link,
      ...more,
    }).pipe(Effect.provide(layer))
  );
  return { sent, applied, error };
};

it('writes each reply where its plan places it, under its own operation', async () => {
  const { sent, applied } = await settle([
    { proposal: { kind: 'comment', body: 'Done.' }, on: { issue: 8, under: 'r1' } },
    { proposal: { kind: 'comment', body: 'Fixed.', under: 'r2' }, on: { issue: 8, under: 'r2' } },
    { kind: 'label', add: ['x'] },
  ]);
  expect(sent).toEqual([
    { subject: '8', operation: 'op0', mark: 'op0', proposal: { kind: 'comment', body: 'Done.', under: 'r1' } },
    { subject: '8', operation: 'op1', mark: 'op1', proposal: { kind: 'comment', body: 'Fixed.', under: 'r2' } },
    { subject: '7', operation: 'op2', mark: 'op2', proposal: { kind: 'label', add: ['x'] } },
  ]);
  expect(applied.map(a => a.issue)).toEqual([8, 8, 7]);
});

it('answers each aside reply on the comment its key names', async () => {
  const yes = { kind: 'comment', body: 'Yes.', under: '8:e2' } as const;
  const on = { issue: 8, under: 'r2' };
  const { sent } = await file([{ proposal: yes, operation: 'op0', answers: '8:e2', on }], [], undefined, {
    more: { aside: true, replies: [{ answers: '8:e2', operation: 'op0', on }] },
  });
  expect(sent.map(s => [s.subject, s.proposal])).toEqual([['8', { kind: 'comment', body: 'Yes.', under: 'r2' }]]);
});

it('after a failed push writes only thread replies, each with a note, and refuses the rest', async () => {
  const unpushed = 'The push with this reply failed, so its changes are not on the pull request yet.';
  const pull: Proposal = { kind: 'pull_request', branch: 'agentgraph/7', base: 'main', title: 't', body: 'b' };
  const { sent, applied } = await settle(
    [
      { proposal: { kind: 'comment', body: 'Fixed.', under: 'r1' }, on: { issue: 8, under: 'r1' } },
      { kind: 'comment', body: 'Landed.' },
      pull,
    ],
    { pushed: { ...pushed, ok: false } }
  );
  expect(sent.map(s => s.proposal)).toEqual([{ kind: 'comment', body: `Fixed.\n\n${unpushed}`, under: 'r1' }]);
  expect(applied.slice(1).map(a => [a.ok, a.reason])).toEqual([
    [false, 'push failed; not applied'],
    [false, 'push failed; not applied'],
  ]);
});

it('opens a pull request only from a head the engine published on its branch', async () => {
  const pull: Proposal = { kind: 'pull_request', branch: 'agentgraph/7', base: 'main', title: 't', body: 'b' };
  const opened = async (more: Parameters<typeof settle>[1]) => (await settle([pull], more)).applied[0]!;
  expect(await opened({ pushed })).toMatchObject({ ok: true });
  expect(await opened({})).toMatchObject({ ok: false });
  expect(await opened({ pushed: { ...pushed, branch: 'agentgraph/8' } })).toMatchObject({ ok: false });
  expect(await opened({ pushed: { branch: 'agentgraph/7', base: 'main', ok: true } })).toMatchObject({ ok: false });
});

it('returns the post an operation already landed instead of writing it again', async () => {
  const proposal: Proposal = { kind: 'comment', body: 'Done.' };
  const { sent, applied } = await settle([proposal], {}, (_, { operation }) =>
    Effect.succeed(operation === 'op0' ? { proposal, ok: true, url: 'u1' } : undefined)
  );
  expect(sent).toEqual([]);
  expect(applied).toEqual([{ proposal, ok: true, url: 'u1', issue: 7, operation: 'op0' }]);
});

it('hands back the writes that landed before one failed, with its error', async () => {
  const { sent, applied, error } = await settle([
    { kind: 'comment', body: 'Done.' },
    { kind: 'comment', body: 'down' },
    { kind: 'label', add: ['x'] },
  ]);
  expect(sent.map(s => s.proposal)).toEqual([{ kind: 'comment', body: 'Done.' }]);
  expect(applied).toEqual([{ proposal: { kind: 'comment', body: 'Done.' }, ok: true, issue: 7, operation: 'op0' }]);
  expect(error?.message).toBe('down');
});

it('places a retried batch as the first try did and skips the writes that already landed', async () => {
  const landed = {
    proposal: { kind: 'comment', body: 'Fixed.', under: 'r2' },
    ok: true,
    issue: 8,
    operation: 'op0',
  } as const;
  const layer = makeTracker(({ proposal }, host) => Effect.succeed({ proposal, ok: true, id: host.subject.id }));
  const { applied } = await Effect.runPromise(
    runSubjectRequest(SettleSubject, 7, {
      writes: [
        { proposal: landed.proposal, operation: 'op0' },
        { proposal: { kind: 'comment', body: 'Done.' }, operation: 'op1', on: { issue: 8, under: 'r1' } },
      ],
      traced: [landed],
      link,
    }).pipe(Effect.provide(layer))
  );
  expect(applied).toEqual([
    landed,
    { proposal: { kind: 'comment', body: 'Done.', under: 'r1' }, ok: true, id: '8', issue: 8, operation: 'op1' },
  ]);
});

it('hands back the writes that landed before a write threw', async () => {
  const layer = makeTracker(({ proposal }) => {
    if ('body' in proposal && proposal.body === 'throw') throw new Error('thrown');
    return Effect.succeed({ proposal, ok: true });
  });
  const { applied, error } = await Effect.runPromise(
    runSubjectRequest(SettleSubject, 7, {
      writes: [
        { proposal: { kind: 'comment', body: 'Done.' }, operation: 'op0' },
        { proposal: { kind: 'comment', body: 'throw' }, operation: 'op1' },
      ],
      traced: [],
      link,
    }).pipe(Effect.provide(layer))
  );
  expect(applied).toEqual([{ proposal: { kind: 'comment', body: 'Done.' }, ok: true, issue: 7, operation: 'op0' }]);
  expect(error?.message).toBe('thrown');
});

it('refuses a settle a plugin sends', async () => {
  const table = makeHandlers([
    { name: 'memo', handles: makeSubjectHandlers({ write: () => Effect.succeed({ proposal, ok: true }) }) },
    { name: 'hook', handles: {} },
  ]);
  const host = makeDispatch(table, () => ({
    settings: undefined,
    env: {},
    files: makePluginFiles(files, 'memo'),
    log: () => {},
    signal: new AbortController().signal,
  }));
  const binding = { caller: 'hook', subject: { plugin: 'memo', id: '7' }, operation: 'x' };
  await expect(
    host('hook', binding).call(SettleSubject, {
      writes: [{ proposal, operation: 'forged' }],
      traced: [],
      link,
      pushed: { ...pushed, ok: true },
    })
  ).rejects.toThrow('only the engine sends');
});

it('reconciles only writes that carry an operation marker', async () => {
  const found: string[] = [];
  const layer = makeTracker(({ proposal }) => Effect.succeed({ proposal, ok: true }), {
    findWrite: (_, { operation }) => (found.push(operation), Effect.succeed(undefined)),
  });
  await Effect.runPromise(writeSubject(7, proposal).pipe(Effect.provide(layer)));
  expect(found).toEqual([]);
  await Effect.runPromise(
    runSubjectRequest(SettleSubject, 7, { writes: [{ proposal, operation: 'op0' }], traced: [], link }).pipe(
      Effect.provide(layer)
    )
  );
  expect(found).toEqual(['op0']);
});

const open = (number: number, title: string, labels: string[] = [], body = '') => ({
  number,
  title,
  body,
  state: 'open' as const,
  labels,
  author: 'morgan',
  url: '',
});
const part = (title: string, size: 'M' | 'XL', more: object = {}) => ({
  kind: 'issue' as const,
  relation: 'part' as const,
  title,
  body: `Change ${title}.\n\n## Done when\n\n- done`,
  size,
  ...more,
});
const file = async (
  writes: Parameters<typeof runSubjectRequest<typeof SettleSubject>>[2]['writes'],
  traced: Applied[] = [],
  listed = [open(7, 'Issue 7')],
  {
    posted = {},
    refuse,
    more = {},
  }: {
    posted?: Record<string, Applied>;
    refuse?: string;
    more?: Partial<Parameters<typeof runSubjectRequest<typeof SettleSubject>>[2]>;
  } = {}
) => {
  const sent: { subject: string; operation: string; proposal: Proposal }[] = [];
  let next = 20 + traced.filter(a => a.proposal.kind === 'issue').length;
  const layer = makeTracker(
    ({ proposal }, host) => {
      sent.push({ subject: host.subject.id, operation: host.operation, proposal });
      if ('title' in proposal && proposal.title === refuse)
        return Effect.succeed({ proposal, ok: false, reason: 'no' });
      return Effect.succeed({ proposal, ok: true, id: String(proposal.kind === 'issue' ? next++ : 99) });
    },
    {
      read: (_, { subject }) => Effect.succeed({ ...open(Number(subject.id), 'Issue'), events: [] }),
      find: () => Effect.succeed(listed),
      findWrite: ({ proposal }, { operation }) =>
        Effect.succeed(proposal.kind === 'issue' ? posted[operation] : undefined),
    }
  );
  const result = await Effect.runPromise(
    runSubjectRequest(SettleSubject, 7, { writes, traced, link, ...more }).pipe(Effect.provide(layer))
  );
  return { sent, ...result };
};

it('files each part once, links it by position, posts the split under its own operation and names the XL parts', async () => {
  const writes = [
    { proposal: part('the parser', 'M'), operation: 'op0' },
    { proposal: part('the docs', 'XL', { stacks_on: 1 }), operation: 'op1' },
  ];
  const first = await file(writes);
  expect(first.sent.map(s => [s.subject, s.operation, s.proposal.kind])).toEqual([
    ['7', 'op0', 'issue'],
    ['7', 'op1', 'issue'],
    ['7', expect.stringMatching(/^op0-[0-9a-f]{16}$/), 'comment'],
  ]);
  expect(first.sent[1]!.proposal).toMatchObject({
    parent: 7,
    labels: ['size/XL'],
    body: expect.stringMatching(/\n\nStacks on #20$/),
  });
  expect(first.sent[2]!.proposal).toMatchObject({ body: 'Split into:\n\n- [ ] #20\n- [ ] #21' });
  expect(first.applied.map(a => [a.operation, a.issue, a.ok])).toEqual(first.sent.map(s => [s.operation, 7, true]));
  expect(first.start).toEqual([{ issue: 21, operation: 'op1' }]);

  const again = await file(writes, [...first.applied]);
  expect(again.sent).toEqual([]);
  expect(again.applied).toEqual(first.applied);
});

it('adds a follow-up to the open issue of its title and refuses the whole batch on one bad proposal', async () => {
  const follow = { kind: 'issue' as const, relation: 'follow-up' as const, title: 'Tidy', body: '## Done when\nTidy' };
  const listed = [open(7, 'Issue 7'), open(9, 'tidy', ['follow-up'], 'Old.\n\nFound while working on #7')];
  const added = await file([{ proposal: follow, operation: 'op0' }], [], listed);
  expect(added.sent).toEqual([
    {
      subject: '9',
      operation: 'op0',
      proposal: { kind: 'comment', body: '## Done when\nTidy\n\nFound while working on #7' },
    },
  ]);
  expect(added.start).toEqual([]);

  const refused = await file(
    [
      { proposal: part('fine', 'M'), operation: 'op0' },
      { proposal: part('Issue 7', 'M'), operation: 'op1' },
    ],
    [],
    listed
  );
  expect(refused.sent).toEqual([]);
  expect(refused.applied.map(a => [a.ok, a.reason])).toEqual([[false, 'Issue 7: an open issue has this title']]);
});

it('hands back the comment that landed when filing fails after it', async () => {
  const layer = makeTracker(({ proposal }) => Effect.succeed({ proposal, ok: true }), {
    read: () => Effect.fail(new TrackerError({ message: 'tracker down' })),
    find: () => Effect.succeed([]),
  });
  const { applied, error } = await Effect.runPromise(
    runSubjectRequest(SettleSubject, 7, {
      writes: [
        { proposal: { kind: 'comment', body: 'Done.' }, operation: 'op0' },
        { proposal: part('A', 'M'), operation: 'op1' },
      ],
      traced: [],
      link,
    }).pipe(Effect.provide(layer))
  );
  expect(applied).toEqual([{ proposal: { kind: 'comment', body: 'Done.' }, ok: true, issue: 7, operation: 'op0' }]);
  expect(error?.message).toBe('tracker down');
});

it('folds the comments and filed issues of an aside into one reply per answered remark', async () => {
  const follow = (title: string, under: string) => ({
    kind: 'issue' as const,
    relation: 'follow-up' as const,
    title,
    body: `## Done when\n${title}`,
    under,
  });
  const { sent, applied } = await file(
    [
      { proposal: { kind: 'comment', body: 'Yes.', under: '7:c1' }, operation: 'r1', answers: '7:c1' },
      { proposal: follow('Tidy', '7:c1'), operation: 'i0', answers: '7:c1' },
      { proposal: follow('Docs', '7:c2'), operation: 'i1', answers: '7:c2' },
    ],
    [],
    undefined,
    {
      more: {
        aside: true,
        replies: [
          { answers: '7:c1', operation: 'r1', on: { issue: 7 } },
          { answers: '7:c2', operation: 'r2', on: { issue: 7, under: 'r9' } },
        ],
      },
    }
  );
  expect(sent.map(s => [s.operation, s.proposal.kind, 'body' in s.proposal && s.proposal.body])).toEqual([
    ['i0', 'issue', expect.stringContaining('Tidy')],
    ['i1', 'issue', expect.stringContaining('Docs')],
    ['r1', 'comment', 'Yes.\n\n#20'],
    ['r2', 'comment', '#21'],
  ]);
  expect(sent[3]!.proposal).toMatchObject({ under: 'r9' });
  const again = await file(
    [{ proposal: follow('Tidy', '7:c1'), operation: 'i0', answers: '7:c1' }],
    [...applied],
    undefined,
    { more: { aside: true, replies: [{ answers: '7:c1', operation: 'r1', on: { issue: 7 } }] } }
  );
  expect(again.sent).toEqual([]);
});

it('finds a follow-up a crashed filing already posted instead of commenting it on itself', async () => {
  const follow = { kind: 'issue' as const, relation: 'follow-up' as const, title: 'Tidy', body: '## Done when\nTidy' };
  const filed: Applied = { proposal: { kind: 'issue', title: 'Tidy', body: 'x' }, ok: true, id: '20' };
  const listed = [open(7, 'Issue 7'), open(20, 'Tidy', ['follow-up'], 'Tidy.\n\nFound while working on #7')];
  const replay = await file([{ proposal: follow, operation: 'op0' }], [], listed, { posted: { op0: filed } });
  expect(replay.sent).toEqual([]);
  expect(replay.applied).toEqual([{ ...filed, operation: 'op0', issue: 7 }]);
});

it('posts the split again when a retry files a part that failed before', async () => {
  const writes = [
    { proposal: part('A', 'M'), operation: 'op0' },
    { proposal: part('B', 'M'), operation: 'op1' },
  ];
  const first = await file(writes, [], undefined, { refuse: 'B' });
  expect(first.sent.at(-1)!.proposal).toMatchObject({ body: 'Split into:\n\n- [ ] #20' });
  const again = await file(
    writes,
    first.applied.filter(a => a.ok)
  );
  expect(again.sent.map(s => s.proposal)).toMatchObject([
    { title: 'B' },
    { body: 'Split into:\n\n- [ ] #20\n- [ ] #21' },
  ]);
});

it('files no issue after a failed push', async () => {
  const follow = { kind: 'issue' as const, relation: 'follow-up' as const, title: 'Tidy', body: '## Done when\nTidy' };
  const { sent, applied } = await file([{ proposal: follow, operation: 'op0' }], [], undefined, {
    more: { pushed: { ...pushed, ok: false } },
  });
  expect(sent).toEqual([]);
  expect(applied.map(a => [a.ok, a.reason])).toEqual([[false, 'push failed; not applied']]);
});

it('refuses a part without a size instead of filing it as a plain issue', async () => {
  const loose = { kind: 'issue', relation: 'part', title: 'A', body: '## Done when\nA' } as never;
  const { sent, error } = await file([{ proposal: loose, operation: 'op0' }]);
  expect([sent, error?.message]).toEqual([[], expect.stringContaining('issue is not a proposal this tracker writes')]);
});
