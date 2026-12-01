import { Effect, Layer } from 'effect';
import type { Rpc } from 'effect/rpc';
import { expect, it } from 'vitest';
import { makeFolderLayer } from '../examples/plugins/trackers/folder.ts';
import { makeDispatch, makeHandlers } from '../src/dispatch.ts';
import pulls from '../src/plugins/pulls.ts';
import { readPlacing, readRunBranches, readWorkedPull } from '../src/run/pull/branch.ts';
import { readOwnBranch } from '../src/run/pull/closed.ts';
import { fileStore, Store } from '../src/store.ts';
import { makeSubjectsLayer, ReadBranches, ReadFollow, ReadPlan, readSubject, Subjects } from '../src/subjects.ts';
import { begin } from '../src/workflow.ts';
import { hostSandbox } from './doubles/sandbox.ts';
import { makeTestGraph } from './fixtures.ts';
import { issuePath, makeIssueSubject, tmp, writeIssueAt } from './kit.ts';

const head = (c: string) => c.repeat(40);

const writeIssue = (dir: string, n: number, state: string, more = '') =>
  writeIssueAt(
    issuePath(dir, n),
    `---\ntitle: Item ${n}\nstate: ${state}\nauthor: morgan\nlabels: []\n${more}---\n\nBody\n`
  );

const writePull = (dir: string, n: number, state: string, branch: string, base = 'main') => {
  writeIssue(dir, n, state);
  writeIssueAt(issuePath(dir, n, 'pull.json'), JSON.stringify({ branch, base, head: head(String(n)) }));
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

type Placing = Rpc.Payload<typeof ReadPlan>;
const ask =
  <R extends typeof ReadPlan | typeof ReadFollow>(request: R) =>
  (dir: string, run: Partial<Placing['run']>, more: Partial<Placing> = {}) =>
    Effect.runPromise(
      Effect.flatMap(Subjects, s =>
        s.send(
          request,
          {
            stacks: true,
            saved: [],
            ...more,
            run: { id: 'run-7', issue: 7, workflow: 'issue', started, template: 'agentgraph/{issue}', ...run },
          } as Rpc.Payload<R>,
          makeIssueSubject(run.stackBase?.pull ?? run.stacksOn ?? 7)
        )
      ).pipe(Effect.provide(makeFolderLayer(dir)))
    ) as Promise<Rpc.Success<R>>;
const readPlan = ask(ReadPlan);
const readFollow = ask(ReadFollow);
const checkout = (branch?: string) => ({ base: 'main', ...(branch && { branch }) });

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

it('places a run on its earlier branch, starts fresh after a closed pull request there, and stacks on the parent pull request', async () => {
  const dir = tmp('pulls');
  writeIssue(dir, 7, 'open');
  writeIssue(dir, 5, 'open');
  writePull(dir, 6, 'open', 'agentgraph/5');
  writePull(dir, 8, 'closed', 'agentgraph/7-old');
  writePull(dir, 9, 'open', 'agentgraph/7-kept');
  const saved = (id: string, branch: string, at: string, workflow = 'issue') => ({
    id,
    issue: 7,
    workflow,
    started: at,
    branch,
  });
  const earlier = '2026-10-15T00:00:00.000Z';
  const later = '2026-10-17T00:00:00.000Z';
  expect(
    await readPlan(
      dir,
      { stacksOn: 5 },
      {
        saved: [
          saved('run-old', 'agentgraph/7-old', earlier),
          saved('run-late', 'agentgraph/7-kept', later),
          saved('run-other', 'agentgraph/7-kept', earlier, 'review'),
        ],
      }
    )
  ).toEqual({
    stackBase: { pull: 6, branch: 'agentgraph/5', sha: head('6') },
    branch: 'agentgraph/7',
    replaces: { pull: 8, run: 'run-old' },
    lines: ['Replaces #8', 'Stacks on #6'],
    drop: ['Stacks on', 'Replaces'],
  });
  expect(await readPlan(dir, {}, { saved: [saved('run-kept', 'agentgraph/7-kept', earlier)] })).toEqual({
    branch: 'agentgraph/7-kept',
    lines: [],
    drop: ['Stacks on'],
  });
  expect(await readPlan(dir, { checkout: checkout('agentgraph/7-old'), stacksOn: 5 }, { stacks: false })).toEqual({
    branch: 'agentgraph/7-old',
    lines: [],
    drop: ['Stacks on'],
  });
});

it('keeps what a run replaces once it saved a checkout, and names a checkout without a branch from the template', async () => {
  const dir = tmp('pulls');
  writeIssue(dir, 7, 'open');
  writeIssue(dir, 5, 'open');
  writePull(dir, 8, 'closed', 'agentgraph/7');
  const stackBase = { pull: 6, branch: 'agentgraph/5', sha: head('6') };
  const plan = { replaces: { pull: 8 } };
  expect(await readPlan(dir, { checkout: checkout('agentgraph/7-2'), stackBase, plan })).toEqual({
    branch: 'agentgraph/7-2',
    replaces: { pull: 8 },
    lines: ['Replaces #8', 'Stacks on #6'],
    drop: ['Stacks on', 'Replaces'],
  });
  expect(await readPlan(dir, { checkout: checkout(), stacksOn: 5 })).toEqual({
    branch: 'agentgraph/7',
    lines: [],
    drop: ['Stacks on'],
  });
});

it('holds a run until what it depends on closes and its stack parent has a pull request, and when that parent was dropped', async () => {
  const dir = tmp('pulls');
  writeIssue(dir, 7, 'open');
  writeIssue(dir, 4, 'open');
  writeIssue(dir, 5, 'open');
  writeIssue(dir, 3, 'closed');
  writeIssue(dir, 2, 'closed');
  writePull(dir, 11, 'merged', 'agentgraph/2');
  const hold = async (run: Partial<Placing['run']>, more?: Partial<Placing>) => (await readPlan(dir, run, more)).hold;
  expect(await hold({ dependsOn: [4, 6], stacksOn: 5 })).toBe('until #4 closes and #5 has a pull request');
  expect(await hold({ stacksOn: 3 })).toBe('#3, which it stacks on, closed without a merged pull request');
  expect(await hold({ stacksOn: 2 })).toBeUndefined();
  expect(await hold({ stacksOn: 3, checkout: checkout() })).toBeUndefined();
  expect(await hold({ stacksOn: 3 }, { stacks: false })).toBeUndefined();
});

it('follows the head of an open stack parent, and the branch it merged into after a merge', async () => {
  const dir = tmp('pulls');
  writeIssue(dir, 7, 'open');
  writePull(dir, 6, 'open', 'agentgraph/5');
  writePull(dir, 8, 'merged', 'agentgraph/4', 'agentgraph/2');
  writePull(dir, 12, 'open', 'agentgraph/2');
  writePull(dir, 13, 'open', 'work/3-7', 'agentgraph/4');
  writeIssueAt(
    issuePath(dir, 13),
    '---\ntitle: Item 13\nstate: open\nauthor: morgan\nlabels: []\n---\n\nStacks on #8\n\nBody\n'
  );
  const stackBase = (pull: number, branch: string) => ({ pull, branch, sha: head('0') });
  expect(await readFollow(dir, { stackBase: stackBase(6, 'agentgraph/5') })).toEqual({
    branch: 'agentgraph/7',
    base: 'agentgraph/5',
    pull: 6,
    head: head('6'),
  });
  expect(
    await readFollow(dir, { stackBase: stackBase(8, 'agentgraph/4'), parent: 3, template: 'work/{parent}-{issue}' })
  ).toEqual({
    branch: 'work/3-7',
    base: 'agentgraph/2',
    pull: 12,
    retarget: {
      kind: 'pull_request',
      branch: 'work/3-7',
      base: 'agentgraph/2',
      title: 'Item 13',
      body: 'Stacks on #12\n\nBody',
    },
  });
  const open = [
    {
      number: 13,
      title: '',
      body: '',
      state: 'open' as const,
      labels: [],
      author: '',
      url: '',
      pull: { branch: 'agentgraph/7', base: 'agentgraph/5', head: head('13') },
    },
  ];
  expect(
    await readFollow(
      dir,
      { stackBase: stackBase(6, 'agentgraph/5') },
      { open: [...open, { ...open[0]!, number: 6, pull: { branch: 'agentgraph/5', base: 'main', head: head('6') } }] }
    )
  ).toMatchObject({ tip: head('13'), head: head('6') });
  expect(await readFollow(dir, {})).toEqual({});
});

it('keeps a run on its saved branch with nothing else when no plugin places it', async () => {
  const graph = makeTestGraph('graph');
  const run = begin(graph.workflows.issue!, { id: 'run-7', subject: makeIssueSubject(7), started });
  const unanswered = makeSubjectsLayer(
    { plugin: 'folder' },
    () => ({ need: () => Promise.reject(new Error('no listed plugin handles it')) }),
    () => false
  );
  const plan = (r: typeof run) =>
    Effect.runPromise(readPlacing(ReadPlan, graph, r, { issue: { stacksOn: 5 } }).pipe(Effect.provide(unanswered)));
  expect(await plan({ ...run, checkout: checkout('agentgraph/7') })).toEqual({ branch: 'agentgraph/7' });
  expect(await plan(run)).toEqual({});
  expect(
    await Effect.runPromise(
      readPlacing(ReadFollow, graph, { ...run, stackBase: { pull: 6, branch: 'agentgraph/5', sha: head('6') } }).pipe(
        Effect.provide(unanswered)
      )
    )
  ).toEqual({});
});

it('starts a replacing run on a free branch with the closed pull request as feedback, and only before it saved a checkout', async () => {
  const dir = tmp('pulls');
  writeIssue(dir, 7, 'open');
  writePull(dir, 8, 'closed', 'agentgraph/7');
  writePull(dir, 9, 'open', 'agentgraph/7-2');
  const graph = makeTestGraph('graph');
  const run = {
    ...begin(graph.workflows.issue!, { id: 'run-7', subject: makeIssueSubject(7), started }),
    plan: { branch: 'agentgraph/7', replaces: { pull: 8 } },
  };
  const layer = Layer.mergeAll(makeFolderLayer(dir), fileStore(tmp('data')), hostSandbox(tmp('origin')));
  const own = (r: typeof run) => Effect.runPromise(readOwnBranch(r).pipe(Effect.provide(layer)));
  const fresh = await own(run);
  expect(fresh.own).toBe('agentgraph/7-3');
  expect(fresh.feedback).toContain('Pull request #8 from agentgraph/7 was closed without merging');
  const saved = { ...run, plan: { ...run.plan, branch: 'agentgraph/7-3' }, checkout: checkout('agentgraph/7-3') };
  expect(await own(saved)).toEqual({ own: 'agentgraph/7-3' });
});
