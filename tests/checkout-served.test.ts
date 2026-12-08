import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer, type Scope, Stream } from 'effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import gitPlugin from '../src/plugins/git.ts';
import { definePlugin, readPlugins } from '../src/plugin.ts';
import { loadGraph } from '../src/folder.ts';
import { OpenCheckout } from '../src/plugins/git/workspace.ts';
import { writeIssueFile } from '../examples/plugins/trackers/folder.ts';
import { makeSandbox, Sandbox } from '../src/sandbox.ts';
import { makeRunnerCall } from '../src/services.ts';
import { startHeartbeat } from '../src/owner.ts';
import { makeProcessArgs } from '../src/serve.ts';
import { makeSubjectsLayer, ReadTracker, type Subjects, writeSubject } from '../src/subjects.ts';
import type { Checkout } from '../src/types.ts';
import { git, isPidRunning, issuePath, runInProcess, tmp } from './kit.ts';

const saved = process.env.AGENTGRAPH_DATA;
const data = tmp('checkout-data');
const served = tmp('checkout-served');
const registries: Record<'served' | 'in process', Awaited<ReturnType<typeof readPlugins>>> = {} as never;
beforeAll(async () => {
  const read = (git?: { container: true }) =>
    readPlugins(
      [gitPlugin],
      { './folder.ts': { container: true }, ...(git && { git }) },
      { dir: new URL('./fixtures/remote/', import.meta.url).pathname, launch: makeProcessArgs }
    );
  process.env.AGENTGRAPH_DATA = served;
  registries.served = await read({ container: true });
  process.env.AGENTGRAPH_DATA = data;
  registries['in process'] = await read();
});
afterAll(() => {
  process.env.AGENTGRAPH_DATA = saved;
});

const makeTrackerFolder = async (registry: (typeof registries)['served']) => {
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
  const host = { data, env: {}, repo: dir, tracker };
  const subjects = makeSubjectsLayer(
    tracker,
    (subject, operation) => registry.openRequests('engine', host, undefined, subject, operation),
    request => registry.handlers.get(request._tag)?.plugin === 'folder'
  );
  const runner = { open: () => Effect.succeed({ lines: () => Stream.die('unused') }) };
  const sandbox = makeSandbox({
    runner,
    openRequests: signal => registry.openRequests('engine', host, signal),
    run: makeRunnerCall(runInProcess),
  });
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

describe.each(['served', 'in process'] as const)('git %s', form => {
  it('pushes twice, rebases and saves on close through a folder tracker served over its socket', async () => {
    const { dir, origin, seed, at, run } = await makeTrackerFolder(registries[form]);
    const published: (string | undefined)[] = [];
    const old = at('main');
    await run(
      Effect.gen(function* () {
        const work = yield* (yield* Sandbox).checkout({ run: '1', from: 'main', branch });
        expect(work.dir.startsWith(served)).toBe(form === 'served');
        expect(readFileSync(`${work.dir}.owner`, 'utf8')).toBe(startHeartbeat());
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
    const { dir, at, run } = await makeTrackerFolder(registries[form]);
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
    const { origin, at, run } = await makeTrackerFolder(registries[form]);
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
});

const stopServedGit = async () => {
  const pid = Number(
    execFileSync('ps', ['-ww', '-o', 'pid=,ppid=,command=', '-A'], { encoding: 'utf8' })
      .split('\n')
      .map(line => line.trim().split(/\s+/))
      .find(
        ([, ppid, ...command]) => ppid === String(process.pid) && command.join(' ').includes('src/plugins/git.ts')
      )?.[0]
  );
  process.kill(pid, 'SIGKILL');
  await vi.waitFor(() => expect(isPidRunning(pid)).toBe(false));
};

it('closes and saves a checkout after the served git process restarts, and keeps it meanwhile', async () => {
  const { origin, run } = await makeTrackerFolder(registries.served);
  await run(
    Effect.gen(function* () {
      const sandbox = yield* Sandbox;
      const work = yield* sandbox.checkout({ run: '2', from: 'main' });
      writeFileSync(join(work.dir, 'b.txt'), 'b\n');
      yield* Effect.promise(stopServedGit);
      yield* Effect.scoped(sandbox.checkout({ from: 'main' }));
      expect(existsSync(work.dir)).toBe(true);
    })
  );
  expect(git(origin, 'show', 'refs/agentgraph/runs/2:b.txt')).toBe('b');
});

it('keeps a mirror and checkouts per instance when one git group serves several', async () => {
  const open = async (name: string) => {
    const seed = tmp(`checkout-${name}-seed`);
    git(seed, 'init', '-q', '-b', 'main');
    writeFileSync(join(seed, 'a.txt'), `${name}\n`);
    git(seed, 'add', '.');
    git(seed, 'commit', '-q', '-m', name);
    const origin = join(tmp(`checkout-${name}-origin`), 'origin.git');
    git(seed, 'init', '-q', '--bare', '-b', 'main', origin);
    git(seed, 'push', '-q', origin, 'main');
    const tracker = definePlugin({
      name: 'origin',
      handles: [ReadTracker],
      hooks: { 'tracker.read': async () => ({ origin }) },
    });
    const data = tmp(`checkout-${name}-data`);
    const dir = tmp(`checkout-${name}-graph`);
    writeFileSync(join(dir, 'settings.yaml'), 'plugins:\n  git:\n    group: gitbox\n');
    const { registry } = await Effect.runPromise(loadGraph(dir, [], undefined, [gitPlugin, tracker], data));
    const requests = registry!.openRequests('engine', { data, env: {}, tracker: { plugin: 'origin' } });
    const work = (await requests.call(OpenCheckout, { from: 'main', owner: startHeartbeat() })) as Checkout;
    return [work.dir.startsWith(data), readFileSync(join(work.dir, 'a.txt'), 'utf8')];
  };
  expect(await open('one')).toEqual([true, 'one\n']);
  expect(await open('two')).toEqual([true, 'two\n']);
});
