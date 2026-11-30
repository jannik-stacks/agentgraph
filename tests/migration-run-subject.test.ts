import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { fileStore, readTraceSync, Store } from '../src/store.ts';
import { makeRun, tmp } from './kit.ts';

const at = '2026-10-16T00:00:01.000Z';

it('moves the issue number of saved runs and traces into a subject, plain and compressed, and backs up once', async () => {
  const data = tmp('migrate-subject');
  const start = makeRun({ id: 'issue-7-1', status: 'running' });
  const oldTrace = [
    { at, step: 'triage', saved: { ...start, issue: 7 } },
    { at, step: 'triage', saved: { status: 'waiting' }, cleared: ['issue'] },
    { at, step: 'triage', saved: { issue: 7 } },
  ];
  const runs = {
    'issue-7-1': { ...start, issue: 7 },
    'bench-1': makeRun({ id: 'bench-1' }),
  };
  for (const [id, run] of Object.entries(runs)) {
    mkdirSync(join(data, id));
    writeFileSync(join(data, id, 'run.json'), JSON.stringify(run));
  }
  const jsonl = oldTrace.map(l => JSON.stringify(l)).join('\n') + '\n';
  writeFileSync(join(data, 'issue-7-1', 'trace.jsonl'), jsonl);
  writeFileSync(join(data, 'bench-1', 'trace.jsonl.zst'), zstdCompressSync(jsonl));
  const migrate = () => execFileSync(process.execPath, ['migrations/8-run-subject.mjs', data, 'github']);

  migrate();
  const files = ['issue-7-1/run.json', 'issue-7-1/trace.jsonl', 'bench-1/trace.jsonl.zst'];
  const after = files.map(f => readFileSync(join(data, f)));
  migrate();

  expect(files.map(f => readFileSync(join(data, f)))).toEqual(after);
  expect(files.every(f => existsSync(join(data, `${f}.bak-8-run-subject`)))).toBe(true);
  expect(existsSync(join(data, 'bench-1/run.json.bak-8-run-subject'))).toBe(false);
  const subject = { plugin: 'github', id: '7' };
  const saved = await Effect.runPromise(
    Effect.flatMap(Store, s => s.list({ subject })).pipe(Effect.provide(fileStore(data)))
  );
  expect(saved).toEqual([{ ...start, subject }]);
  expect(readTraceSync(data, 'issue-7-1').map(l => ('saved' in l ? [l.saved, l.cleared] : []))).toEqual([
    [{ ...start, subject }, undefined],
    [{ status: 'waiting' }, ['subject']],
    [{ subject }, undefined],
  ]);
  expect(readTraceSync(data, 'bench-1')).toEqual(readTraceSync(data, 'issue-7-1'));
});
