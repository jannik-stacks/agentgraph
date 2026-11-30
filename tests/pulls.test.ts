import { Effect, Layer } from 'effect';
import type { Rpc } from 'effect/rpc';
import { expect, it } from 'vitest';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { makeDispatch, makeHandlers } from '../src/dispatch.ts';
import pulls from '../src/plugins/pulls.ts';
import { readRunBranches, readWorkedPull } from '../src/run/pull/branch.ts';
import { fileStore, Store } from '../src/store.ts';
import { makeSubjectsLayer, ReadBranches, readSubject, Subjects } from '../src/subjects.ts';
import { begin } from '../src/workflow.ts';
import { makeTestGraph } from './fixtures.ts';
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

const pull = (number: number, open: boolean, branch = 'agentgraph/7') => ({
  number,
  branch,
  base: 'main',
  head: head(String(number)),
  open,
});

const readBranches = (layer: Layer.Layer<Subjects>, payload: Rpc.Payload<typeof ReadBranches>) =>
  Effect.runPromise(Effect.flatMap(Subjects, s => s.send(ReadBranches, payload)).pipe(Effect.provide(layer)));

const started = '2026-10-16T00:00:00.000Z';

it('names each run from its saved branch or its template and ranks the pull requests it is given on that branch', async () => {
  const found = await readBranches(makeFolderLayer(tmp('pulls')), {
    runs: [
      { id: 'on-7', issue: 7, parent: 3, template: 'agentgraph/{parent}-{issue}' },
      { id: 'moved', issue: 5, branch: 'agentgraph/3-7', template: 'agentgraph/{issue}' },
      { id: 'bare', issue: 6, template: 'agentgraph/{issue}' },
      { id: 'unnamed', issue: 4 },
    ],
    pulls: [pull(8, false, 'agentgraph/3-7'), pull(9, true, 'agentgraph/3-7'), pull(10, false, 'agentgraph/3-7')],
  });
  const ranked = {
    branch: 'agentgraph/3-7',
    pulls: [pull(9, true, 'agentgraph/3-7'), pull(10, false, 'agentgraph/3-7'), pull(8, false, 'agentgraph/3-7')],
  };
  expect(found).toEqual({ 'on-7': ranked, moved: ranked, bare: { branch: 'agentgraph/6', pulls: [] } });
});

it('looks the pull requests up by branch when it is given none, and finds none without a tracker', async () => {
  const dir = tmp('pulls');
  writeIssue(dir, 7, 'open');
  writePull(dir, 8, 'closed', 'agentgraph/7');
  writePull(dir, 9, 'open', 'agentgraph/7');
  const payload = { runs: [{ id: 'on-7', issue: 7, template: 'agentgraph/{issue}' }] };
  const table = makeHandlers([{ ...pulls, handles: pulls.handles ?? {} }]);
  const host = { settings: undefined, env: {}, files: { dir }, log: () => {}, signal: new AbortController().signal };
  const alone = makeSubjectsLayer(
    { plugin: 'none' },
    (subject, operation) => makeDispatch(table, () => host)('engine', { caller: 'engine', subject, operation }),
    () => true
  );
  expect(await readBranches(makeFolderLayer(dir), payload)).toEqual({
    'on-7': { branch: 'agentgraph/7', pulls: [pull(9, true), pull(8, false)] },
  });
  expect(await readBranches(alone, payload)).toEqual({ 'on-7': { branch: 'agentgraph/7', pulls: [] } });
});

it('reads no branches when no listed plugin answers', async () => {
  const graph = makeTestGraph('graph');
  const run = begin(graph.workflows.issue!, { id: 'run-7', subject: makeIssueSubject(7), started });
  const seven = { number: 7, title: 'Item 7', body: '', state: 'open' as const, labels: [], author: 'morgan', url: '' };
  const unanswered = makeSubjectsLayer(
    { plugin: 'folder' },
    () => ({ need: () => Promise.reject(new Error('no listed plugin handles it')) }),
    () => false
  );
  expect(await Effect.runPromise(readRunBranches(graph, [run], [seven]).pipe(Effect.provide(unanswered)))).toEqual({});
});

it('fills the parent into the branch of the run whose pull request feedback lands on', async () => {
  const dir = tmp('pulls');
  writeIssue(dir, 7, 'open', 'parent: 3\n');
  writePull(dir, 9, 'open', 'work/3-7');
  const small = makeTestGraph('graph');
  const graph = { ...small, workflows: { issue: { ...small.workflows.issue!, branch: 'work/{parent}-{issue}' } } };
  const run = begin(graph.workflows.issue, { id: 'run-7', subject: makeIssueSubject(7), started });
  const worked = Effect.gen(function* () {
    yield* (yield* Store).put(run);
    return yield* readWorkedPull(graph, yield* readSubject(7));
  });
  const layer = Layer.mergeAll(makeFolderLayer(dir), fileStore(tmp('data')));
  expect(await Effect.runPromise(worked.pipe(Effect.provide(layer)))).toBe(9);
});
