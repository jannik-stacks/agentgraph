import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { readTraceSync } from '../src/store.ts';
import { tmp } from './kit.ts';

const at = (s: number) => `2026-10-16T00:00:0${s}.000Z`;
const event = (s: number, actor: string, body: string, more: object = {}) => ({
  id: `e${s}`,
  issue: 7,
  kind: 'comment',
  actor,
  bot: false,
  trusted: true,
  at: at(s),
  ...more,
  comment: { id: '', author: actor, body, at: at(s) },
});
const request = (command: string | undefined, text: string) => ({ ...(command && { command }), text });
const withRequest = (e: ReturnType<typeof event>, r: object) => ({ ...e, comment: { ...e.comment, agentRequest: r } });

const oldTrace = [
  { at: at(1), step: 'implement', event: withRequest(event(1, 'morgan', '/agent go'), request(undefined, 'go')) },
  {
    at: at(2),
    step: 'implement',
    event: withRequest(event(2, 'cli', '/agent:restart:review', { source: 'cli' }), request('restart:review', '')),
    meta: { engine: { origin: { plugin: 'bench', version: 'v1', job: 'smoke', input: {} } } },
  },
  {
    at: at(3),
    step: 'implement',
    event: withRequest(event(3, 'router-7', ':plan:stop wrong', { source: 'run' }), request('plan:stop', 'wrong')),
  },
  {
    at: at(4),
    step: 'implement',
    applied: { proposal: { kind: 'tell', issue: 7, text: 'use v2' }, ok: true, id: 'run-7' },
  },
];

const source = (origin: string, actor: string) => ({ origin, actor, trusted: true });
const newTrace = [
  { at: at(1), step: 'implement', event: event(1, 'morgan', '/agent go') },
  {
    at: at(2),
    step: 'implement',
    call: { id: 'e2', at: at(2), issue: 7, source: source('cli', 'cli'), verb: 'restart', input: { step: 'review' } },
    meta: { engine: { origin: { plugin: 'bench', version: 'v1', job: 'smoke', input: {} } } },
  },
  {
    at: at(3),
    step: 'implement',
    call: {
      id: 'e3',
      at: at(3),
      issue: 7,
      source: source('run', 'router-7'),
      verb: 'stop',
      workflow: 'plan',
      input: { why: 'wrong' },
    },
  },
  {
    at: at(4),
    step: 'implement',
    applied: {
      proposal: { kind: 'tell', issue: 7, verb: 'answer', input: { text: 'use v2' } },
      ok: true,
      id: 'run-7',
    },
  },
];

it('turns cli and run event lines into call lines and tells into verb calls, plain and compressed', () => {
  const data = tmp('migrate-calls');
  for (const id of ['run-7', 'run-8']) mkdirSync(join(data, id));
  const jsonl = oldTrace.map(l => JSON.stringify(l)).join('\n') + '\n';
  writeFileSync(join(data, 'run-7', 'trace.jsonl'), jsonl);
  writeFileSync(join(data, 'run-8', 'trace.jsonl.zst'), zstdCompressSync(jsonl));
  const migrate = () => execFileSync('sh', ['migrations/2-verb-calls.sh', data]);

  migrate();
  const files = ['run-7/trace.jsonl', 'run-8/trace.jsonl.zst'];
  const after = files.map(f => readFileSync(join(data, f)));
  migrate();

  expect(files.map(f => readFileSync(join(data, f)))).toEqual(after);
  expect(files.every(f => existsSync(join(data, `${f}.bak-2-verb-calls`)))).toBe(true);
  expect(['run-7', 'run-8'].map(id => readTraceSync(data, id))).toEqual([newTrace, newTrace]);
});
