import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { readTraceSync } from '../src/store.ts';
import { makeRun, tmp } from './kit.ts';

const at = '2026-10-16T00:00:01.000Z';
const oldTrace = [
  { at, step: 'implement', saved: { status: 'waiting', eyes: { issue: 8, undo: { kind: 'react', comment: '5' } } } },
  { at, step: 'implement', saved: { status: 'running' }, cleared: ['eyes', 'waiting'] },
  { at, step: 'implement', saved: { tries: 1 }, cleared: ['eyes'] },
];
const newTrace = [
  { at, step: 'implement', saved: { status: 'waiting' } },
  { at, step: 'implement', saved: { status: 'running' }, cleared: ['waiting'] },
  { at, step: 'implement', saved: { tries: 1 } },
];

it('moves the stored 👀 into the defaults plugin meta and drops it from traces, plain and compressed', () => {
  const data = tmp('migrate-eyes');
  const runs = {
    'run-7': { ...makeRun({ id: 'run-7' }), eyes: { issue: 8, undo: { kind: 'react', comment: '5', review: true } } },
    'run-8': { ...makeRun({ id: 'run-8' }), meta: { bench: { job: 1 } }, eyes: { issue: 7, undo: { kind: 'react' } } },
  };
  for (const [id, run] of Object.entries(runs)) {
    mkdirSync(join(data, id));
    writeFileSync(join(data, id, 'run.json'), JSON.stringify(run));
  }
  const jsonl = oldTrace.map(l => JSON.stringify(l)).join('\n') + '\n';
  writeFileSync(join(data, 'run-7', 'trace.jsonl'), jsonl);
  writeFileSync(join(data, 'run-8', 'trace.jsonl.zst'), zstdCompressSync(jsonl));
  const migrate = () => execFileSync('sh', ['migrations/4-run-eyes.sh', data]);

  migrate();
  const files = ['run-7/run.json', 'run-8/run.json', 'run-7/trace.jsonl', 'run-8/trace.jsonl.zst'];
  const after = files.map(f => readFileSync(join(data, f)));
  migrate();

  expect(files.map(f => readFileSync(join(data, f)))).toEqual(after);
  expect(files.every(f => existsSync(join(data, `${f}.bak-4-run-eyes`)))).toBe(true);
  const read = (id: string) => JSON.parse(readFileSync(join(data, id, 'run.json'), 'utf8'));
  expect([read('run-7'), read('run-8')]).toEqual([
    { ...makeRun({ id: 'run-7' }), meta: { defaults: { reactions: [{ issue: 8, comment: '5', review: true }] } } },
    { ...makeRun({ id: 'run-8' }), meta: { bench: { job: 1 }, defaults: { reactions: [{ issue: 7 }] } } },
  ]);
  expect(['run-7', 'run-8'].map(id => readTraceSync(data, id))).toEqual([newTrace, newTrace]);
});
