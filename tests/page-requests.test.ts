import { Effect, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { expect, it, vi } from 'vitest';
import { makeInstanceHost } from '../src/engine.ts';
import { ReadEvents } from '../src/plugin.ts';
import { engine } from '../src/requests.ts';
import { TrackerError } from '../src/subjects.ts';
import { makePageHost } from '../studio/plugins.ts';
import { tmp } from './kit.ts';

it('reads events through the typed request in only the selected instance', async () => {
  const cursor = '2026-11-09T00:00:00.000Z';
  const read = vi.fn(() => Effect.succeed([]));
  const foreign = vi.fn(() => Effect.succeed([]));
  const host = makeInstanceHost({ data: tmp('page-requests') });
  const selected = makePageHost({ ...host, tracker: { readEvents: read } }, 'dashboard');
  const other = makeInstanceHost({ data: tmp('page-requests-other') });
  makePageHost({ ...other, tracker: { readEvents: foreign } }, 'dashboard');
  await expect(selected.call(ReadEvents, { cursor })).resolves.toEqual([]);
  expect(read.mock.calls).toEqual([[cursor]]);
  expect(foreign).not.toHaveBeenCalled();
  expect(selected).not.toHaveProperty('readEvents');
});

it('checks the request schema before reading tracker events', async () => {
  const read = vi.fn(() => Effect.succeed([]));
  const host = makeInstanceHost({ data: tmp('page-requests') });
  const page = makePageHost({ ...host, tracker: { readEvents: read } }, 'dashboard');
  const changed = Rpc.make(ReadEvents._tag, { payload: { cursor: Schema.Int }, success: Schema.String });
  await expect(page.call(changed, { cursor: 1 })).rejects.toThrow('another schema');
  expect(read).not.toHaveBeenCalled();
});

it('refuses engine mutations and unsupported trigger filters before reading events', async () => {
  const read = vi.fn(() => Effect.succeed([]));
  const host = makeInstanceHost({ data: tmp('page-requests') });
  const page = makePageHost({ ...host, tracker: { readEvents: read } }, 'dashboard');
  await expect(page.call(engine.stopRun, { id: 'r1', why: 'stop' })).rejects.toThrow('no plugin handles');
  await expect(page.call(ReadEvents, { cursor: '', on: {} })).rejects.toThrow('do not accept trigger filters');
  expect(read).not.toHaveBeenCalled();
});

it('preserves a tracker refusal through the typed page request', async () => {
  const host = makeInstanceHost({ data: tmp('page-requests') });
  const tracker = { readEvents: () => Effect.fail(new TrackerError({ message: 'events unavailable' })) };
  const page = makePageHost({ ...host, tracker }, 'dashboard');
  await expect(page.call(ReadEvents, { cursor: '' })).rejects.toMatchObject({
    _tag: 'TrackerError',
    message: 'events unavailable',
  });
});

it('checks event payloads before dispatching to the tracker', async () => {
  const read = vi.fn(() => Effect.succeed([]));
  const host = makeInstanceHost({ data: tmp('page-requests') });
  const page = makePageHost({ ...host, tracker: { readEvents: read } }, 'dashboard');
  await expect(page.call(ReadEvents, { cursor: 1 as never })).rejects.toThrow('payload');
  expect(read).not.toHaveBeenCalled();
});
