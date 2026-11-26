import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { readRunSync, readTraceSync } from '../src/store.ts';
import type { Run, Trace } from '../src/types.ts';
import { tmp } from './kit.ts';

const at = (s: number) => `2026-10-16T00:00:0${s}.000Z`;
const cursor = { at: at(1), base: 'b1' };
const comment = { id: 'c1', author: 'morgan', body: '/agent go', at: at(3) };
const spoken = { id: 'c1', issue: 7, kind: 'comment', actor: 'morgan', bot: false, trusted: true, at: at(3), comment };

const oldRun = {
  id: 'run-7',
  workflow: 'issue',
  issue: 7,
  step: 'merge',
  status: 'waiting',
  tries: 0,
  rounds: {},
  sessions: { implement: { id: 's1', home: '/h', seen: cursor } },
  judges: { review: { id: 'j1', home: '/j', seen: cursor } },
  answers: [{ asked: 'Hello or hi?', said: 'hello' }],
  seen: at(3),
  said: [{ issue: 8, under: 'r1' }],
  base: { pull: 6, branch: 'agentgraph/6', sha: 'abc' },
  by: 'router-7',
  owed: ['types'],
  started: at(0),
};

const oldTrace = [
  { at: at(0), step: 'implement', saved: { ...oldRun, step: 'implement', unshown: true } },
  { at: at(1), step: 'implement', event: { type: 'start', session: 's1', model: 'm', home: '/h' } },
  { at: at(3), step: 'merge', spoken, meta: { source: 'cli' } },
  { at: at(4), step: 'merge', told: { text: ':stop not needed', by: 'router-7' } },
  { at: at(5), step: 'merge', heard: { event: 'c1', plugin: 'mention', does: 'none', usd: 0.25 } },
  {
    at: at(6),
    step: 'merge',
    saved: { step: 'merge', sessions: oldRun.sessions, answers: oldRun.answers },
    cleared: ['unshown', 'feedback'],
  },
];

const newRun = {
  id: 'run-7',
  workflow: 'issue',
  issue: 7,
  step: 'merge',
  status: 'waiting',
  tries: 0,
  rounds: {},
  sessions: { implement: { id: 's1', home: '/h', newsCursor: cursor } },
  judges: { review: { id: 'j1', home: '/j', newsCursor: cursor } },
  answers: [{ question: 'Hello or hi?', answer: 'hello' }],
  eventCursor: at(3),
  replyTo: [{ issue: 8, under: 'r1' }],
  stackBase: { pull: 6, branch: 'agentgraph/6', sha: 'abc' },
  parent: 'router-7',
  pendingChecks: ['types'],
  started: at(0),
};

const fold = (trace: readonly Trace[]) => {
  const run: Partial<Run> = {};
  for (const t of trace) {
    if (!('saved' in t)) continue;
    Object.assign(run, t.saved);
    for (const k of t.cleared ?? []) delete run[k];
  }
  return run;
};

const jsonl = (lines: object[]) => lines.map(l => JSON.stringify(l)).join('\n') + '\n';

it('migrates stored runs and traces, plain and compressed, so the folded trace gives the run', () => {
  const data = tmp('migrate');
  for (const id of ['run-7', 'run-8']) {
    mkdirSync(join(data, id));
    writeFileSync(join(data, id, 'run.json'), `${JSON.stringify({ ...oldRun, id }, null, 2)}\n`);
  }
  writeFileSync(join(data, 'run-7', 'trace.jsonl'), jsonl(oldTrace));
  writeFileSync(join(data, 'run-8', 'trace.jsonl.zst'), zstdCompressSync(jsonl(oldTrace)));
  const migrate = () => execFileSync('sh', ['migrations/1-stored-names.sh', data]);

  migrate();
  const files = ['run-7/run.json', 'run-7/trace.jsonl', 'run-8/run.json', 'run-8/trace.jsonl.zst'];
  const after = files.map(f => readFileSync(join(data, f)));
  migrate();

  expect(files.map(f => readFileSync(join(data, f)))).toEqual(after);
  expect(files.every(f => existsSync(join(data, `${f}.bak-1-stored-names`)))).toBe(true);
  expect(JSON.parse(readFileSync(join(data, 'run-7/run.json.bak-1-stored-names'), 'utf8'))).toEqual(oldRun);
  const read = ['run-7', 'run-8'].map(id => ({ run: readRunSync(data, id), trace: readTraceSync(data, id) }));
  expect(read.map(({ run }) => run)).toEqual([
    { ...newRun, id: 'run-7' },
    { ...newRun, id: 'run-8' },
  ]);
  expect(read.map(({ run, trace }) => ({ ...fold(trace), id: run?.id }))).toEqual(read.map(({ run }) => run));
  expect(read[1]!.trace).toEqual(read[0]!.trace);
  expect(read[0]!.trace.slice(1, 5)).toEqual([
    { at: at(1), step: 'implement', sessionEvent: { type: 'start', session: 's1', model: 'm', home: '/h' } },
    { at: at(3), step: 'merge', event: spoken, meta: { source: 'cli' } },
    {
      at: at(4),
      step: 'merge',
      event: {
        id: `tell-${at(4)}`,
        issue: 7,
        kind: 'comment',
        actor: 'router-7',
        bot: false,
        trusted: true,
        at: at(4),
        source: 'run',
        comment: {
          id: '',
          author: 'router-7',
          body: ':stop not needed',
          agentRequest: { command: 'stop', text: 'not needed' },
          at: at(4),
        },
      },
    },
    { at: at(5), step: 'merge', hook: { event: 'c1', plugin: 'mention', move: 'none', usd: 0.25 } },
  ]);
  expect(read[0]!.trace[5]).toMatchObject({ cleared: ['statusUnsynced', 'feedback'] });
});
