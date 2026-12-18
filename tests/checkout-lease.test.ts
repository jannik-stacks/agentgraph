import { Effect, Fiber } from 'effect';
import { expect, it, vi } from 'vitest';
import { makeDispatch, makeHandlers } from '../src/dispatch.ts';
import type { RequestHost } from '../src/define.ts';
import type { Proposal } from '../src/proposal.ts';
import { makeSubjectHandlers } from '../src/plugins/subjects.ts';
import { makeSubjectsLayer, readLease, writeSubject } from '../src/subjects.ts';
import type { Checkout } from '../src/types.ts';

type Write = NonNullable<Parameters<typeof makeSubjectHandlers>[0]['write']>;

const work = { dir: '/work' } as Checkout;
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

const readLeasedDir = (lease: string | undefined, host: Pick<RequestHost, 'readCheckout'>, read = readLease) => {
  try {
    return read(lease, host)?.dir ?? '';
  } catch (error) {
    return String(error);
  }
};

it('hands the checkout to a tracker that imports its own copy of the engine modules', async () => {
  vi.resetModules();
  const copy = await import('../src/subjects.ts');
  const layer = makeTracker(({ checkout }, host) =>
    Effect.succeed({ proposal, ok: true, id: readLeasedDir(checkout, host, copy.readLease) })
  );
  const applied = await Effect.runPromise(writeSubject(7, proposal, work).pipe(Effect.provide(layer)));
  expect(applied.id).toBe('/work');
});

it('keeps the checkout leased until an interrupted write settles', async () => {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let seen: string | undefined;
  const layer = makeTracker(({ checkout }, host) =>
    Effect.promise(async () => {
      entered.resolve();
      await gate.promise;
      seen = readLeasedDir(checkout, host);
      return { proposal, ok: true };
    })
  );
  const fiber = Effect.runFork(writeSubject(7, proposal, work).pipe(Effect.provide(layer)));
  await entered.promise;
  const stopped = Effect.runPromise(Fiber.interrupt(fiber));
  gate.resolve();
  await stopped;
  expect(seen).toBe('/work');
});
