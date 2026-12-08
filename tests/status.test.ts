import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Redacted } from 'effect';
import { expect, it } from 'vitest';
import { readInstallationReach } from '../src/plugins/github.ts';
import { readEngineErrors } from '../src/engine.ts';
import { findRunsWaitingOnPeople } from '../src/status.ts';
import { formatNextSteps } from '../src/plugins/next.ts';
import { fileStore, Store } from '../src/store.ts';
import { formatReason, type Run } from '../src/record.ts';
import { makeRun, makeIssueSubject } from './kit.ts';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const app = { repo: 'o/r', id: '42', key: Redacted.make(privateKey) };

const run = (id: string, issue: number, status: Run['status'], reason?: string) =>
  JSON.stringify(
    makeRun({
      id,
      workflow: 'fix',
      subject: { plugin: 'github', id: String(issue) },
      step: 's',
      status,
      ...(reason && { reason }),
      started: 'x',
    })
  );

const answers: Record<string, unknown> = {
  'GET /repos/o/r/installation': { id: 9 },
  'POST /app/installations/9/access_tokens': {
    token: 'tok',
    expires_at: '2999-01-01T00:00:00Z',
  },
};

const check = async (repositories: string[]) => {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    calls.push(`${init.method ?? 'GET'} ${u.pathname}`);
    if (init.body) bodies.push(JSON.parse(String(init.body)));
    const body =
      u.pathname === '/installation/repositories'
        ? { repositories: repositories.map(full_name => ({ full_name })) }
        : answers[`${init.method ?? 'GET'} ${u.pathname}`];
    return new Response(JSON.stringify(body), { status: body ? 200 : 404 });
  };
  const data = mkdtempSync(join(tmpdir(), 'agentgraph-status-'));
  for (const [id, issue, status, reason] of [
    ['a', 3, 'waiting', 'which one?'],
    ['b', 4, 'waiting'],
    ['c', 5, 'done'],
  ] as const) {
    mkdirSync(join(data, id));
    writeFileSync(join(data, id, 'run.json'), run(id, issue, status, reason));
  }
  const runs = await Effect.runPromise(Effect.flatMap(Store, s => s.list()).pipe(Effect.provide(fileStore(data))));
  const lines = [
    ...(await Effect.runPromise(readInstallationReach(app, fetch))),
    ...findRunsWaitingOnPeople(runs).flatMap(r => formatNextSteps(r, { plugin: 'github', repo: 'o/r' })),
  ];
  return { lines, calls, bodies };
};

it('warns about extra repos and lists waiting runs', async () => {
  const { lines, calls, bodies } = await check(['o/r', 'o/other']);
  expect(bodies).toEqual([{ permissions: { metadata: 'read' } }]);
  expect(lines.slice(0, 2)).toEqual([
    'The installation reaches 1 repo(s) besides o/r: o/other',
    '  Narrow it at https://github.com/settings/installations',
  ]);
  expect(lines.filter(l => l.includes('is waiting'))).toHaveLength(2);
  expect(lines.join('\n')).toContain('Answer at https://github.com/o/r/issues/3');
  expect(lines.join('\n')).toContain('Review the PR linked from https://github.com/o/r/issues/4');
  expect(lines.join('\n')).not.toContain('#5');
  expect(calls.filter(c => c.startsWith('POST'))).toEqual(['POST /app/installations/9/access_tokens']);
});

it('stays quiet about a single repo', async () => {
  const { lines } = await check(['o/r']);
  expect(lines).toEqual([
    'a fix #3 is waiting: which one?',
    '  Answer at https://github.com/o/r/issues/3',
    'b fix #4 is waiting',
    '  Review the PR linked from https://github.com/o/r/issues/4',
  ]);
});

it('does not link a different source owner to the configured GitHub repository', () => {
  const other = {
    ...makeRun({ id: 'foreign', status: 'waiting', reason: 'which one?' }),
    subject: makeIssueSubject(3),
  };
  expect(formatNextSteps(other, { plugin: 'github', repo: 'o/r' }, '', ['say'])).toEqual([
    'foreign issue #3 is waiting: which one?',
  ]);
});

it('says how to continue on the local tracker, and leaves out a run that waits on its child', () => {
  const base = { workflow: 'issue', step: 'merge', tries: 0, rounds: {}, started: 'x' } as const;
  const runs = [
    { ...base, id: 'a', subject: makeIssueSubject(3), status: 'waiting', reason: 'which one?' },
    { ...base, id: 'b', subject: makeIssueSubject(4), status: 'waiting' },
    { ...base, id: 'p', subject: makeIssueSubject(5), status: 'waiting', waiting: { on: 'run', id: 'c' } },
    { ...base, id: 'c', subject: makeIssueSubject(5), status: 'running', parent: 'p' },
  ] as Run[];
  const lines = findRunsWaitingOnPeople(runs).flatMap(r =>
    formatNextSteps(r, undefined, '', ['say', 'merge', 'review'])
  );
  expect(lines.join('\n')).toContain(`agi say 3 "<answer>"`);
  expect(lines.join('\n')).toContain(`agi merge 4`);
  expect(lines.join('\n')).toContain(`agi review 4 changes "<why>"`);
  expect(lines.join('\n')).not.toContain('#5');
  const bare = findRunsWaitingOnPeople(runs).flatMap(r => formatNextSteps(r, undefined, '', ['merge']));
  expect(bare.filter(l => l.startsWith('  '))).toEqual(['  agi merge 4']);
});

it('lists a run at its limits with what to do', () => {
  const why = 'Spent $10.04 of the $10 usd-per-run limit, from settings.yaml. Add agent:usd-per-run:15 to continue.';
  const base = { workflow: 'issue', step: 'implement', tries: 0, rounds: {}, started: 'x' } as const;
  const limited = {
    ...base,
    id: 'a',
    subject: makeIssueSubject(3),
    status: 'waiting',
    waiting: { why },
  } as Run;
  expect(
    findRunsWaitingOnPeople([limited]).flatMap(r =>
      formatNextSteps(r, { plugin: 'github', repo: 'acme/app' }, '', ['say'])
    )
  ).toEqual([`a issue #3 is waiting: ${why}`]);
});

it('names the cause of an engine error from the parked run, which keeps it out of the shown reason', () => {
  const data = mkdtempSync(join(tmpdir(), 'engine-errors-'));
  const question = 'SandboxError: /Users/me/work failed';
  const run = {
    ...makeRun({ id: 'r', status: 'waiting', retried: true, waiting: { on: 'engine' }, reason: question }),
    subject: makeIssueSubject(1),
  };
  expect([readEngineErrors(data, [run]), formatReason(run)]).toEqual([
    [`cause    ${question}`, `trace    ${join(data, 'r', 'trace.jsonl')}`],
    'Stopped by an engine error.',
  ]);
});
