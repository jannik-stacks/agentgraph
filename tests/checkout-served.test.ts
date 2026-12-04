import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer, type Scope, Stream } from 'effect';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { makeGitWorkspaces } from '../src/plugins/git.ts';
import { readPlugins } from '../src/plugin.ts';
import { writeIssueFile } from '../examples/plugins/trackers/folder.ts';
import { makeSandbox, Runner, Sandbox } from '../src/sandbox.ts';
import { makeProcessArgs } from '../src/serve.ts';
import { makeSubjectsLayer, type Subjects, writeSubject } from '../src/subjects.ts';
import type { Checkout } from '../src/types.ts';
import { git, issuePath, runInProcess, tmp } from './kit.ts';

const saved = process.env.AGENTGRAPH_DATA;
const data = tmp('checkout-data');
let registry: Awaited<ReturnType<typeof readPlugins>>;
beforeAll(async () => {
  process.env.AGENTGRAPH_DATA = data;
  registry = await readPlugins(
    [],
    { './folder.ts': { container: true } },
    { dir: new URL('./fixtures/remote/', import.meta.url).pathname, launch: makeProcessArgs }
  );
});
afterAll(() => {
  process.env.AGENTGRAPH_DATA = saved;
});

const makeTrackerFolder = async () => {
  const dir = tmp('checkout-tracker');
  const origin = join(dir, 'origin.git');
  const seed = tmp('checkout-seed');
  git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(join(seed, 'a.txt'), 'a\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'a');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(seed, 'push', '-q', origin, 'main');
  await writeIssueFile(dir, { title: 'Add files', author: 'alice', labels: [] }, 'body');
  const tracker = { plugin: 'folder', dir };
  const subjects = makeSubjectsLayer(
    tracker,
    (subject, operation) =>
      registry.openRequests('engine', { data, env: {}, repo: dir, tracker }, undefined, subject, operation),
    request => registry.handlers.has(`folder/${request._tag}`)
  );
  const runner = Layer.succeed(Runner, { open: () => Effect.succeed({ lines: () => Stream.die('unused') }) });
  const sandbox = makeSandbox({
    workspaces: makeGitWorkspaces({ data, origin, mirror: origin }),
    run: runInProcess,
  }).pipe(Layer.provide(runner));
  const at = (ref: string) => git(dir, '--git-dir', origin, 'rev-parse', ref);
  const run = <A, E>(effect: Effect.Effect<A, E, Sandbox | Subjects | Scope.Scope>) =>
    Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(Layer.merge(subjects, sandbox))));
  return { dir, origin, seed, at, run };
};

const branch = 'agentgraph/1';
const keep = 'refs/agentgraph/runs/1';

const pushFile = (work: Checkout, file: string) =>
  Effect.gen(function* () {
    writeFileSync(join(work.dir, file), `${file}\n`);
    return yield* writeSubject(1, { kind: 'push', branch, message: `add ${file}` }, work);
  });

it('pushes twice, rebases and saves on close through a folder tracker served over its socket', async () => {
  const { dir, origin, seed, at, run } = await makeTrackerFolder();
  const published: (string | undefined)[] = [];
  const old = at('main');
  await run(
    Effect.gen(function* () {
      const work = yield* (yield* Sandbox).checkout({ run: '1', from: 'main', branch });
      const reasons = [];
      for (const file of ['b.txt', 'c.txt']) {
        reasons.push((yield* pushFile(work, file)).reason);
        published.push(work.published);
      }
      expect(reasons).toEqual([undefined, undefined]);
      git(seed, 'commit', '-q', '--allow-empty', '-m', 'moved');
      git(seed, 'push', '-q', origin, 'main');
      const rebased = yield* writeSubject(1, { kind: 'rebase', branch, from: old, onto: at('main') }, work);
      expect(rebased.reason).toBeUndefined();
      published.push(work.published);
      writeFileSync(join(work.dir, 'd.txt'), 'd\n');
    })
  );
  expect(new Set(published).size).toBe(3);
  expect(published.every(p => p && /^[0-9a-f]{40}$/.test(p))).toBe(true);
  expect(git(dir, '--git-dir', origin, 'log', '--format=%s', branch)).toBe('add c.txt\nadd b.txt\nmoved\na');
  expect(git(dir, '--git-dir', origin, 'rev-parse', `${published[2]}^{tree}`)).toBe(at(`${branch}^{tree}`));
  expect(git(dir, '--git-dir', origin, 'log', '-1', '--format=%B', keep)).toContain(`baseline ${published[2]}`);
  expect(git(dir, '--git-dir', origin, 'ls-tree', '--name-only', keep)).toBe('a.txt\nb.txt\nc.txt\nd.txt');
});

it('retries a push whose reply failed after the branch moved, building on its own push', async () => {
  const { dir, at, run } = await makeTrackerFolder();
  await run(
    Effect.gen(function* () {
      const work = yield* (yield* Sandbox).checkout({ run: '1', from: 'main', branch });
      yield* pushFile(work, 'b.txt');
      const pull = { kind: 'pull_request' as const, branch, base: 'main', title: 'Add b', body: 'b' };
      expect((yield* writeSubject(1, pull, work)).ok).toBe(true);
      const path = issuePath(dir, 2, 'pull.json');
      const saved = readFileSync(path, 'utf8');
      writeFileSync(path, JSON.stringify({ ...JSON.parse(saved), base: 'gone' }));
      const lost = yield* Effect.flip(pushFile(work, 'c.txt'));
      expect(lost.message).toContain('no branch gone');
      writeFileSync(path, saved);
      expect((yield* pushFile(work, 'c.txt')).reason).toBeUndefined();
      expect(git(dir, '--git-dir', work.git.GIT_DIR, 'rev-parse', `${work.published}^{tree}`)).toBe(
        at(`${branch}^{tree}`)
      );
    })
  );
});

it('keeps the head and published of a local rebase it refuses for a merge commit', async () => {
  const { origin, at, run } = await makeTrackerFolder();
  const old = at('main');
  await run(
    Effect.gen(function* () {
      const work = yield* (yield* Sandbox).checkout({ run: '1', from: 'main', branch });
      yield* pushFile(work, 'b.txt');
      const before = { head: work.head, published: work.published };
      const tip = at(branch);
      const merge = git(origin, 'commit-tree', `${tip}^{tree}`, '-p', tip, '-p', old, '-m', 'merge');
      const refused = yield* writeSubject(1, { kind: 'rebase', branch, from: old, onto: tip, head: merge }, work);
      expect(refused.reason).toContain('merge commits');
      expect({ head: work.head, published: work.published }).toEqual(before);
    })
  );
});
