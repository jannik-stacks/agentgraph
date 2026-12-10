import { Effect, Schema } from 'effect';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { Rpc } from 'effect/rpc';
import { expect, it, vi } from 'vitest';
import { makeInstanceHost } from '../src/engine.ts';
import { ListRunRecords, ReadEvents, ReadRunFacts } from '../src/plugin.ts';
import { engine, ReadCredential } from '../src/requests.ts';
import { TrackerError } from '../src/subjects.ts';
import { makePageHost } from '../studio/plugins.ts';
import { makeIssueSubject, makeRun, tmp } from './kit.ts';

it('projects local run facts without disclosing journal contents', async () => {
  const data = tmp('page-facts');
  mkdirSync(join(data, 'r1'));
  writeFileSync(join(data, 'r1', 'run.json'), JSON.stringify(makeRun({ id: 'r1', body: 'secret-body' })));
  writeFileSync(
    join(data, 'r1', 'checks.jsonl'),
    JSON.stringify({
      at: '2026',
      step: 'build',
      check: { check: 'test', pass: true, ms: 0, value: { private: 'secret-check' } },
      version: 'v1',
      usd: 0,
    }) + '\n'
  );
  writeFileSync(
    join(data, 'r1', 'trace.jsonl'),
    [
      { at: '2026', step: 'build', plugin: 'other', data: 'secret-plugin' },
      { at: '2026', step: 'build', sessionEvent: { type: 'tool', id: 'tool', name: 'tool', input: 'secret-tool' } },
      {
        at: '2026',
        step: 'build',
        sessionEvent: { type: 'usage', input: 2, output: 3, usd: 1, model: 'secret-model' },
      },
      { at: '2026', step: 'build', saved: { status: 'waiting', waiting: { why: 'secret-reason' } }, cleared: ['body'] },
      {
        at: '2026',
        step: 'build',
        event: { id: 'e', issue: 1, kind: 'comment', actor: 'secret-actor', bot: false, trusted: true, at: '2026' },
      },
    ]
      .map(row => JSON.stringify(row))
      .join('\n') + '\n'
  );
  const page = makePageHost(makeInstanceHost({ data }), 'dashboard');
  const records = await page.call(ListRunRecords, {});
  const facts = await page.call(ReadRunFacts, { id: 'r1' });
  expect(records).toHaveLength(1);
  expect(JSON.stringify({ records, facts })).not.toContain('secret-');
  expect(facts.checks).toEqual([{ at: '2026', step: 'build', check: { pass: true } }]);
  expect(facts.trace).toHaveLength(3);
});

it.each(['..', '.', '../other', 'missing', '/absolute', 'other\\run'])('refuses invalid or absent run %s', async id => {
  const page = makePageHost(makeInstanceHost({ data: tmp('page-facts') }), 'dashboard');
  await expect(page.call(ReadRunFacts, { id })).rejects.toMatchObject({ _tag: 'Refused', reason: 'no run' });
});

it('does not follow a linked run directory', async () => {
  const data = tmp('page-local');
  const foreign = tmp('page-foreign');
  writeFileSync(join(foreign, 'run.json'), JSON.stringify(makeRun({ id: 'foreign' })));
  symlinkSync(foreign, join(data, 'linked'));
  const page = makePageHost(makeInstanceHost({ data }), 'dashboard');
  expect(await page.call(ListRunRecords, {})).toEqual([]);
  await expect(page.call(ReadRunFacts, { id: 'linked' })).rejects.toMatchObject({ _tag: 'Refused', reason: 'no run' });
});

it.each(['run.json', 'checks.jsonl', 'checks.jsonl.zst', 'trace.jsonl', 'trace.jsonl.zst'])(
  'refuses a linked %s',
  async name => {
    const data = tmp('page-local');
    const foreign = tmp('page-foreign');
    mkdirSync(join(data, 'r1'));
    if (name !== 'run.json') writeFileSync(join(data, 'r1', 'run.json'), JSON.stringify(makeRun({ id: 'r1' })));
    writeFileSync(join(foreign, name), JSON.stringify(makeRun({ id: 'foreign' })));
    symlinkSync(join(foreign, name), join(data, 'r1', name));
    const page = makePageHost(makeInstanceHost({ data }), 'dashboard');
    await expect(page.call(ReadRunFacts, { id: 'r1' })).rejects.toMatchObject({
      _tag: 'Refused',
      reason: 'run data unavailable',
    });
  }
);

it('does not list a linked run record', async () => {
  const data = tmp('page-local');
  const foreign = tmp('page-foreign');
  mkdirSync(join(data, 'r1'));
  writeFileSync(join(foreign, 'run.json'), JSON.stringify(makeRun({ id: 'foreign' })));
  symlinkSync(join(foreign, 'run.json'), join(data, 'r1', 'run.json'));
  const page = makePageHost(makeInstanceHost({ data }), 'dashboard');
  await expect(page.call(ListRunRecords, {})).rejects.toMatchObject({
    _tag: 'Refused',
    reason: 'run data unavailable',
  });
});

it('refuses a regular-file run id as absent', async () => {
  const data = tmp('page-local');
  writeFileSync(join(data, 'r1'), 'not a directory');
  const page = makePageHost(makeInstanceHost({ data }), 'dashboard');
  await expect(page.call(ReadRunFacts, { id: 'r1' })).rejects.toMatchObject({ _tag: 'Refused', reason: 'no run' });
});

it('reads compressed local journals', async () => {
  const data = tmp('page-local');
  mkdirSync(join(data, 'r1'));
  writeFileSync(join(data, 'r1', 'run.json'), JSON.stringify(makeRun({ id: 'r1' })));
  writeFileSync(
    join(data, 'r1', 'checks.jsonl.zst'),
    zstdCompressSync(
      JSON.stringify({
        at: '2026',
        step: 'build',
        check: { check: 'test', pass: true, ms: 0 },
        version: 'v1',
        usd: 0,
      }) + '\n'
    )
  );
  const page = makePageHost(makeInstanceHost({ data }), 'dashboard');
  expect((await page.call(ReadRunFacts, { id: 'r1' })).checks).toEqual([
    { at: '2026', step: 'build', check: { pass: true } },
  ]);
  symlinkSync(join(data, 'r1', 'checks.jsonl.zst'), join(data, 'r1', 'trace.jsonl.zst'));
  await expect(page.call(ReadRunFacts, { id: 'r1' })).rejects.toMatchObject({
    _tag: 'Refused',
    reason: 'run data unavailable',
  });
});

it('sanitizes malformed journal failures', async () => {
  const data = tmp('page-local');
  mkdirSync(join(data, 'r1'));
  writeFileSync(join(data, 'r1', 'run.json'), JSON.stringify(makeRun({ id: 'r1' })));
  writeFileSync(join(data, 'r1', 'checks.jsonl'), '{"secret-sentinel":true}\n');
  const page = makePageHost(makeInstanceHost({ data }), 'dashboard');
  const error = await page.call(ReadRunFacts, { id: 'r1' }).catch((failure: unknown) => failure);
  expect(error).toMatchObject({ _tag: 'Refused', reason: 'run data unavailable' });
  expect(JSON.stringify(error)).not.toContain('secret-sentinel');
  expect(JSON.stringify(error)).not.toContain(data);
  expect(error).not.toHaveProperty('cause');
});

it('reads only the selected store regardless of page name or run subject', async () => {
  const local = tmp('page-local');
  const foreign = tmp('page-foreign');
  mkdirSync(join(local, 'r1'));
  mkdirSync(join(local, 'r3'));
  mkdirSync(join(foreign, 'r2'));
  const { subject: _subject, ...independent } = makeRun({ id: 'r1' });
  writeFileSync(join(local, 'r1', 'run.json'), JSON.stringify(independent));
  writeFileSync(join(local, 'r3', 'run.json'), JSON.stringify(makeRun({ id: 'r3', subject: makeIssueSubject(3) })));
  writeFileSync(join(foreign, 'r2', 'run.json'), JSON.stringify(makeRun({ id: 'r2' })));
  const first = makePageHost(makeInstanceHost({ data: local }), 'first');
  const second = makePageHost(makeInstanceHost({ data: local }), 'second');
  const other = makePageHost(makeInstanceHost({ data: foreign }), 'first');
  expect((await first.call(ListRunRecords, {})).map(run => run.id).toSorted()).toEqual(['r1', 'r3']);
  expect(await first.call(ReadRunFacts, { id: 'r1' })).toEqual({ checks: [], trace: [] });
  expect(await second.call(ReadRunFacts, { id: 'r1' })).toEqual({ checks: [], trace: [] });
  expect(await second.call(ReadRunFacts, { id: 'r3' })).toEqual({ checks: [], trace: [] });
  await expect(first.call(ReadRunFacts, { id: 'r2' })).rejects.toMatchObject({ _tag: 'Refused', reason: 'no run' });
  expect((await other.call(ListRunRecords, {})).map(run => run.id)).toEqual(['r2']);
});

it('lists runs without reading journals and rejects mismatched facts schemas', async () => {
  const host = makeInstanceHost({ data: tmp('page-facts') });
  const read = vi.fn(host.store.read);
  const readChecks = vi.fn(host.store.readChecks);
  const page = makePageHost({ ...host, store: { ...host.store, read, readChecks } }, 'dashboard');
  await page.call(ListRunRecords, {});
  const changed = Rpc.make(ReadRunFacts._tag, { payload: { id: Schema.Int }, success: Schema.String });
  await expect(page.call(changed, { id: 1 })).rejects.toThrow('another schema');
  expect(read).not.toHaveBeenCalled();
  expect(readChecks).not.toHaveBeenCalled();
});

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
  await expect(page.call(ReadCredential, { reference: 'secret' })).rejects.toThrow('no plugin handles');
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
