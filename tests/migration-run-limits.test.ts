import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { readTraceSync } from '../src/store.ts';
import type { Run } from '../src/types.ts';
import { makeRun, tmp } from './kit.ts';

const at = '2026-10-16T00:00:01.000Z';
const label = { name: 'agent:usd-per-run:3', actor: 'morgan', at };
const first = { usdPerRun: { value: 0.4 }, minutes: { value: 30 } };
const raised = { usdPerRun: { value: 3, label }, minutes: { value: 30 }, timeout: true };
const why = 'Spent $0.50 of the $0.4 usd-per-run limit.';

it('moves stored limits into the limits plugin meta, minutes and costNote, plain and compressed', () => {
  const data = tmp('migrate-limits');
  const start = makeRun({ id: 'run-7' });
  const oldTrace = [
    { at, step: 'implement', saved: { ...start, limits: first } },
    { at, step: 'implement', saved: { status: 'waiting', waiting: { on: 'limits', why } } },
    { at, step: 'implement', saved: { status: 'running', limits: raised }, cleared: ['waiting'] },
    { at, step: 'implement', saved: { tries: 1 }, cleared: ['limits'] },
    { at, step: 'implement', saved: { limits: raised } },
  ];
  const runs = {
    'run-7': { ...start, status: 'running', tries: 1, limits: raised },
    'run-8': { ...makeRun({ id: 'run-8' }), meta: { bench: { job: 1 } }, limits: first },
  };
  for (const [id, run] of Object.entries(runs)) {
    mkdirSync(join(data, id));
    writeFileSync(join(data, id, 'run.json'), JSON.stringify(run));
  }
  const jsonl = oldTrace.map(l => JSON.stringify(l)).join('\n') + '\n';
  writeFileSync(join(data, 'run-7', 'trace.jsonl'), jsonl);
  writeFileSync(join(data, 'run-8', 'trace.jsonl.zst'), zstdCompressSync(jsonl));
  const migrate = () => execFileSync('sh', ['migrations/5-run-limits.sh', data]);

  migrate();
  const files = ['run-7/run.json', 'run-8/run.json', 'run-7/trace.jsonl', 'run-8/trace.jsonl.zst'];
  const after = files.map(f => readFileSync(join(data, f)));
  migrate();

  expect(files.map(f => readFileSync(join(data, f)))).toEqual(after);
  expect(files.every(f => existsSync(join(data, `${f}.bak-5-run-limits`)))).toBe(true);
  const read = (id: string): Run => JSON.parse(readFileSync(join(data, id, 'run.json'), 'utf8'));
  expect([read('run-7'), read('run-8')]).toEqual([
    { ...start, status: 'running', tries: 1, minutes: 30, costNote: 'of $3', meta: { limits: raised } },
    { ...makeRun({ id: 'run-8' }), minutes: 30, costNote: 'of $0.4', meta: { bench: { job: 1 }, limits: first } },
  ]);
  const folded: Record<string, unknown> = {};
  for (const line of readTraceSync(data, 'run-7')) {
    if (!('saved' in line)) continue;
    Object.assign(folded, line.saved);
    for (const key of line.cleared ?? []) delete folded[key];
  }
  const { meta: _meta, ...migrated } = read('run-7');
  expect(folded).toEqual(migrated);
  expect(readTraceSync(data, 'run-8')).toEqual(readTraceSync(data, 'run-7'));
});
