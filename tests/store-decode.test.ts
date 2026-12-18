import { Effect, Logger, Stream } from 'effect';
import { expect, it, vi } from 'vitest';
import { fileStore, pruneLogs, readChecksSync, readRunSync, Store, writeIdleRunsCompressed } from '../src/store.ts';
import { tmp, write } from './kit.ts';

const run = {
  id: 'r1',
  workflow: 'w',
  step: 's',
  status: 'running' as const,
  tries: 0,
  rounds: {},
  sessions: {},
  started: 'now',
};
const at = { at: '2026-11-01T00:00:00Z', step: 's' };

const withStore = <A>(dir: string, f: (store: Store['Service']) => Effect.Effect<A, unknown>) =>
  Effect.runPromise(Effect.flatMap(Store, f).pipe(Effect.provide(fileStore(dir))));

it('decodes a stored run, and treats one that does not decode as missing with a warning naming the file', async () => {
  const dir = tmp('store-decode');
  write(dir, {
    'r1/run.json': JSON.stringify(run),
    'r2/run.json': JSON.stringify({ ...run, id: 'r2', status: 'asking' }),
  });
  expect(readRunSync(dir, 'r1')).toEqual(run);
  const warnings: string[] = [];
  const logger = Logger.layer([Logger.make(({ message }) => void warnings.push(String(message)))]);
  const replaced = { ...run, id: 'r2' };
  const read = await withStore(dir, s =>
    Effect.all([s.getRecord('r2'), Effect.andThen(s.put(replaced), s.getRecord('r2'))]).pipe(Effect.provide(logger))
  );
  const skipped = expect.stringMatching(/^1 skipped run .*r2\/run\.json: .*status/s);
  expect([read, warnings]).toEqual([
    [undefined, replaced],
    [skipped, skipped],
  ]);
});

it('lists the runs that decode and warns about the file and reason of one that does not', async () => {
  const dir = tmp('store-decode');
  write(dir, {
    'r1/run.json': JSON.stringify(run),
    'r2/run.json': JSON.stringify({ ...run, id: 'r2', status: 'asking' }),
  });
  const warnings: string[] = [];
  const logger = Logger.layer([Logger.make(({ message }) => void warnings.push(String(message)))]);
  const listed = await withStore(dir, s => s.listRecords().pipe(Effect.provide(logger)));
  expect(listed).toEqual([run]);
  expect(warnings).toEqual([expect.stringMatching(/^1 skipped run .*r2\/run\.json: .*status/s)]);
});

it('ignores a restoration marker when listing run directories', async () => {
  const dir = tmp('store-restoring');
  write(dir, { 'r1/run.json': JSON.stringify(run), restoring: '' });
  const warnings: string[] = [];
  const logger = Logger.layer([Logger.make(({ message }) => void warnings.push(String(message)))]);
  const listed = await withStore(dir, s => s.listRecords().pipe(Effect.provide(logger)));
  expect([listed, warnings]).toEqual([[run], []]);
});

it('names the file and row of a trace or check line that does not decode, and skips an incomplete last row', async () => {
  const dir = tmp('store-decode');
  const outcome = { ...at, outcome: { kind: 'pass' }, run: { step: 's', status: 'running', tries: 0, rounds: {} } };
  const check = { ...at, check: { check: 'c', pass: true, ms: 1 }, version: 'v', usd: 0 };
  write(dir, {
    'r1/run.json': JSON.stringify(run),
    'r1/trace.jsonl': `${JSON.stringify(outcome)}\n${JSON.stringify({ ...at, verdict: {} })}\n`,
    'r1/checks.jsonl': `${JSON.stringify(check)}\n{"at":`,
  });
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(readChecksSync(dir, 'r1')).toEqual([check]);
  expect(error).toHaveBeenCalledWith(expect.stringMatching(/skipped incomplete JSONL row at line 2/));
  await expect(withStore(dir, s => Stream.runCollect(s.read('r1')))).rejects.toThrow(/r1\/trace\.jsonl:2/);
});

it('ignores stray files in run lists and reads their missing trace and checks as empty', async () => {
  const dir = tmp('store-decode');
  write(dir, { 'r1/run.json': JSON.stringify(run), stray: 'x' });
  const warnings: string[] = [];
  const logger = Logger.layer([Logger.make(({ message }) => void warnings.push(String(message)))]);
  const read = await withStore(dir, s =>
    Effect.all([
      s.listRecords().pipe(Effect.provide(logger)),
      Stream.runCollect(s.read('stray')),
      s.readChecks('stray'),
      Effect.promise(() => writeIdleRunsCompressed(dir, 1)),
      Effect.promise(() => pruneLogs(dir)),
    ])
  );
  expect(read).toEqual([[run], [], [], undefined, { files: 0, bytes: 0 }]);
  expect(warnings).toEqual([]);
  await expect(withStore(dir, s => s.getRecord('stray'))).rejects.toThrow(/ENOTDIR/);
});
