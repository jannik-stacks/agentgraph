import { Effect } from 'effect';
import type { Rpc } from 'effect/rpc';
import { expect, it } from 'vitest';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { findSubjects, ReadBranches, Subjects } from '../src/subjects.ts';
import { issuePath, makeIssueSubject, tmp, writeIssueAt } from './kit.ts';

const head = (c: string) => c.repeat(40);

const writeIssue = (dir: string, n: number, state: string, more = '') =>
  writeIssueAt(
    issuePath(dir, n),
    `---\ntitle: Item ${n}\nstate: ${state}\nauthor: morgan\nlabels: []\n${more}---\n\nBody\n`
  );

const writePull = (dir: string, n: number, state: string, branch: string) => {
  writeIssue(dir, n, state);
  writeIssueAt(issuePath(dir, n, 'pull.json'), JSON.stringify({ branch, base: 'main', head: head(String(n)) }));
};

const readBranches = (dir: string, payload: Rpc.Payload<typeof ReadBranches>) =>
  Effect.runPromise(
    Effect.flatMap(Subjects, s => s.send(ReadBranches, payload)).pipe(Effect.provide(makeFolderLayer(dir)))
  );

const run = (id: string, n: number, branch?: string) => ({
  id,
  subject: makeIssueSubject(n),
  workflow: 'issue',
  ...(branch && { checkout: { base: 'main', branch } }),
});

it('names a run without a checkout from its workflow branch and prefers the open pull request on that branch', async () => {
  const dir = tmp('pulls');
  writeIssue(dir, 7, 'open');
  writePull(dir, 8, 'closed', 'agentgraph/7');
  writePull(dir, 9, 'open', 'agentgraph/7');
  writeIssue(dir, 6, 'open');
  const found = await readBranches(dir, {
    runs: [run('on-7', 7), run('on-6', 6), run('moved', 5, 'agentgraph/7')],
    templates: { issue: 'agentgraph/{issue}' },
  });
  const nine = { branch: 'agentgraph/7', base: 'main', head: head('9'), subject: 9 };
  expect(found).toEqual({ 'on-7': nine, moved: nine });
});

it('matches only among the subjects it is given and fills the parent into the branch', async () => {
  const dir = tmp('pulls');
  writeIssue(dir, 7, 'open', 'parent: 3\n');
  writePull(dir, 8, 'closed', 'agentgraph/3-7');
  writePull(dir, 9, 'open', 'agentgraph/3-7');
  const listed = await Effect.runPromise(findSubjects({ state: 'all' }).pipe(Effect.provide(makeFolderLayer(dir))));
  const found = await readBranches(dir, {
    runs: [run('on-7', 7)],
    templates: { issue: 'agentgraph/{parent}-{issue}' },
    subjects: listed.filter(t => t.number !== 9),
  });
  expect(found).toEqual({ 'on-7': { branch: 'agentgraph/3-7', base: 'main', head: head('8'), subject: 8 } });
});
