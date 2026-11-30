import { Effect, Fiber, Struct } from 'effect';
import { expect, it } from 'vitest';
import { makeDispatch, makeHandlers } from '../src/dispatch.ts';
import { makeSubjectHandlers } from '../src/plugins/subjects.ts';
import type { Proposal } from '../src/proposal.ts';
import { readDigest } from '../src/requests.ts';
import { makeSubjectsLayer, WriteSubject, writeSubject } from '../src/subjects.ts';
import type { Checkout } from '../src/types.ts';
import { tmp } from './kit.ts';

type Write = NonNullable<Parameters<typeof makeSubjectHandlers>[0]['write']>;

const seen = tmp('checkout-seen');
const makeWork = (dir = seen): Checkout => ({
  dir,
  base: 'b1',
  git: { GIT_DIR: dir, GIT_WORK_TREE: dir },
  input: '/in',
});
const proposal: Proposal = { kind: 'comment', body: 'hi' };

const makeTracker = (write: Write) => {
  const handles = makeSubjectHandlers({ write });
  const table = makeHandlers([{ name: 'memo', handles }]);
  const tracker = { plugin: 'memo' };
  return makeSubjectsLayer(
    tracker,
    (subject, operation) =>
      makeDispatch(table, () => ({
        settings: undefined,
        env: {},
        files: { dir: '/unused' },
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
  expect(sent).toEqual(Struct.omit(makeWork(), ['input']));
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
  const write = { request: WriteSubject._tag, digest: readDigest(WriteSubject) };
  const table = makeHandlers([
    { name: 'memo', handles: makeSubjectHandlers({ write: () => Effect.succeed({ proposal, ok: true }) }) },
    { name: 'hook', needs: { write }, handles: {} },
  ]);
  const host = makeDispatch(table, () => ({
    settings: undefined,
    env: {},
    files: { dir: '/unused' },
    log: () => {},
    signal: new AbortController().signal,
  }));
  const binding = { caller: 'hook', subject: { plugin: 'memo', id: '7' }, operation: 'x' };
  await expect(
    host('hook', binding).need(WriteSubject._tag, { proposal, checkout: makeWork() }, WriteSubject)
  ).rejects.toThrow('only the engine sends');
});
