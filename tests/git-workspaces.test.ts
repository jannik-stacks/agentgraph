import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { Deferred, Effect, Exit, Fiber, Stream } from 'effect';
import { expect, it, vi } from 'vitest';

import gitPlugin, { makeGitCalls } from '../src/plugins/git.ts';
import { createLock } from '../src/owner.ts';
import { readPlugins } from '../src/plugin.ts';
import { readGit } from '../src/git.ts';
import { CloseCheckout, OpenCheckout } from '../src/plugins/git/workspace.ts';
import { makeSandbox, Sandbox } from '../src/sandbox.ts';
import { makeRunnerCall } from '../src/services.ts';
import type { Checkout } from '../src/types.ts';
import { type GitOrigin, git, openGitRequests, runInProcess, tmp } from './kit.ts';

const makeOrigin = () => {
  const seed = tmp('workspaces-seed');
  git(seed, 'init', '-q', '-b', 'main');
  writeFileSync(join(seed, 'a.txt'), 'a\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'a');
  const origin = join(tmp('workspaces-origin'), 'origin.git');
  git(seed, 'init', '-q', '--bare', '-b', 'main', origin);
  git(seed, 'push', '-q', origin, 'main');
  return origin;
};

type Requests = ReturnType<typeof openGitRequests>;

const runSandbox = <A, E>(origin: GitOrigin, effect: Effect.Effect<A, E, Sandbox>, wrap = (r: Requests) => r) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        makeSandbox({
          openRequests: wrap(openGitRequests(origin)),
          run: makeRunnerCall(runInProcess),
          runner: { open: () => Effect.succeed({ lines: () => Stream.die('unused') }) },
        })
      )
    )
  );

const readRef = (repo: string, ref: string) => git(repo, 'for-each-ref', '--format=%(objectname)', ref);

it('stops a checkout promptly while it still prepares', async () => {
  const origin = makeOrigin();
  const reached = Deferred.makeUnsafe<void>();
  const exit = await runSandbox(
    {
      data: tmp('workspaces-data'),
      origin,
      token: () => Effect.runPromise(Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)),
    },
    Effect.gen(function* () {
      const sandbox = yield* Sandbox;
      const fiber = yield* Effect.forkChild(Effect.scoped(sandbox.checkout({ run: '1', from: 'main' })));
      yield* Deferred.await(reached);
      yield* Fiber.interrupt(fiber).pipe(Effect.timeout('5 seconds'));
      return yield* Fiber.await(fiber);
    })
  );
  expect(Exit.hasInterrupts(exit)).toBe(true);
});

it('closes a checkout that finished opening after its caller was stopped', async () => {
  const origin = makeOrigin();
  const opened = Promise.withResolvers<string>();
  const gate = Promise.withResolvers<void>();
  const dir = await runSandbox(
    { data: tmp('workspaces-data'), origin, mirror: origin },
    Effect.gen(function* () {
      const sandbox = yield* Sandbox;
      const fiber = yield* Effect.forkChild(Effect.scoped(sandbox.checkout({ from: 'main' })));
      const dir = yield* Effect.promise(() => opened.promise);
      yield* Fiber.interrupt(fiber);
      gate.resolve();
      return dir;
    }),
    requests => signal => ({
      call: (async (request, input) => {
        const answer = await requests(signal).call(request, input as never);
        if (request._tag !== OpenCheckout._tag) return answer;
        opened.resolve((answer as { dir: string }).dir);
        await gate.promise;
        return answer;
      }) as ReturnType<Requests>['call'],
    })
  );
  await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
});

it('saves work on top of what a copy of the checkout published', async () => {
  const origin = makeOrigin();
  const published = await runSandbox(
    { data: tmp('workspaces-data'), origin, mirror: origin },
    Effect.scoped(
      Effect.gen(function* () {
        const sandbox = yield* Sandbox;
        const work = yield* sandbox.checkout({ run: '1', from: 'main' });
        writeFileSync(join(work.dir, 'b.txt'), 'b\n');
        const tree = yield* sandbox.readSnapshot({ work });
        const publish = gitPlugin.handles!['git.writePublished']!.hook;
        return yield* Effect.promise(() =>
          publish({ work, tree, head: work.base }, { signal: new AbortController().signal } as never)
        );
      })
    )
  );
  expect(published).toBeTruthy();
  expect(git(origin, 'log', '-1', '--format=%B', 'refs/agentgraph/runs/1')).toContain(`baseline ${published}`);
  expect(git(origin, 'log', '-1', '--format=%P', 'refs/agentgraph/runs/1')).toContain(published);
});

it('refuses to close a checkout it did not open', async () => {
  const requests = openGitRequests({ data: tmp('workspaces-data'), origin: makeOrigin() });
  await expect(requests().call(CloseCheckout, { work: '/no/such/checkout' })).rejects.toThrow('/no/such/checkout');
});

it('leaves no checkout paths behind when stopped while making them', async () => {
  const origin = makeOrigin();
  const reached = Promise.withResolvers<string>();
  const gate = Promise.withResolvers<void>();
  const { mkdir } = fsp;
  const spy = vi.spyOn(fsp, 'mkdir').mockImplementation(async (path, options) => {
    if (String(path).includes('/cache/input/')) {
      reached.resolve(String(path));
      await gate.promise;
    }
    return mkdir(path, options);
  });
  syncBuiltinESMExports();
  const input = await runSandbox(
    { data: tmp('workspaces-data'), origin, mirror: origin },
    Effect.gen(function* () {
      const sandbox = yield* Sandbox;
      const fiber = yield* Effect.forkChild(Effect.scoped(sandbox.checkout({ run: '1', from: 'main' })));
      const input = yield* Effect.promise(() => reached.promise);
      yield* Fiber.interrupt(fiber);
      return input;
    })
  ).finally(() => {
    spy.mockRestore();
    syncBuiltinESMExports();
  });
  await new Promise(resolve => setTimeout(resolve, 300));
  gate.resolve();
  await new Promise(resolve => setTimeout(resolve, 300));
  await vi.waitFor(() => expect(existsSync(input)).toBe(false));
});

it('writes no attempt after its save was interrupted', async () => {
  const origin = makeOrigin();
  const exit = await runSandbox(
    { data: tmp('workspaces-data'), origin, mirror: origin },
    Effect.scoped(
      Effect.gen(function* () {
        const sandbox = yield* Sandbox;
        const work = yield* sandbox.checkout({ run: '1', from: 'main' });
        writeFileSync(join(work.dir, 'b.txt'), 'b\n');
        yield* sandbox.saveWorkspace({ run: '1', work });
        const release = yield* Effect.promise(() => createLock(`${work.git.GIT_INDEX_FILE}.write.lock`));
        const save = yield* Effect.forkChild(sandbox.saveWorkspace({ run: '1', work }));
        yield* Effect.sleep('300 millis');
        yield* Fiber.interrupt(save);
        yield* Effect.promise(release);
        return yield* Fiber.await(save);
      })
    )
  );
  expect(Exit.hasInterrupts(exit)).toBe(true);
  expect(readRef(origin, 'refs/agentgraph/attempts/1/1')).not.toBe('');
  expect(readRef(origin, 'refs/agentgraph/attempts/1/2')).toBe('');
  expect(git(origin, 'ls-tree', '--name-only', 'refs/agentgraph/runs/1')).toBe('a.txt\nb.txt');
});

it('finishes a close that was stopped while it saved the run', async () => {
  const origin = makeOrigin();
  const requests = openGitRequests({ data: tmp('workspaces-data'), origin, mirror: origin });
  const work = (await requests().call(OpenCheckout, { run: '1', from: 'main', owner: 'test' })) as Checkout;
  writeFileSync(join(work.dir, 'b.txt'), 'b\n');
  const release = await createLock(`${work.git.GIT_INDEX_FILE}.write.lock`);
  const stop = new AbortController();
  const stopped = requests(stop.signal).call(CloseCheckout, { work: work.dir });
  await new Promise(resolve => setTimeout(resolve, 300));
  stop.abort();
  await stopped.catch(() => undefined);
  await release();
  await requests().call(CloseCheckout, { work: work.dir });
  expect(git(origin, 'ls-tree', '--name-only', 'refs/agentgraph/runs/1')).toBe('a.txt\nb.txt');
  expect(existsSync(work.dir)).toBe(false);
});

it('stages a snapshot only once another process left the checkout index', async () => {
  const origin = makeOrigin();
  const other = spawn('sleep', ['30']);
  try {
    const tree = await runSandbox(
      { data: tmp('workspaces-data'), origin, mirror: origin },
      Effect.scoped(
        Effect.gen(function* () {
          const sandbox = yield* Sandbox;
          const work = yield* sandbox.checkout({ run: '1', from: 'main' });
          writeFileSync(join(work.dir, 'b.txt'), 'b\n');
          const lock = `${work.git.GIT_INDEX_FILE}.write.lock`;
          writeFileSync(lock, `${other.pid}:0123456789ab:${hostname()}`);
          const snapshot = yield* Effect.forkChild(sandbox.readSnapshot({ work }));
          yield* Effect.sleep('300 millis');
          expect(snapshot.pollUnsafe()).toBeUndefined();
          rmSync(lock);
          return yield* Fiber.join(snapshot);
        })
      )
    );
    expect(tree).toMatch(/^[0-9a-f]{40}$/);
  } finally {
    other.kill();
  }
});

it('creates one graph ref when several runs save the same graph at once', async () => {
  const origin = makeOrigin();
  const graph = tmp('workspaces-graph');
  writeFileSync(join(graph, 'graph.yaml'), 'agents: {}\n');
  const trees = await runSandbox(
    { data: tmp('workspaces-data'), origin, mirror: origin },
    Effect.flatMap(Sandbox, s =>
      Effect.all(
        Array.from({ length: 8 }, () => s.writeGraph({ dir: graph })),
        { concurrency: 8 }
      )
    )
  );
  expect(new Set(trees).size).toBe(1);
  expect(readRef(origin, `refs/agentgraph/graphs/${trees[0]}`)).toBe(trees[0]);
});

it('opens the retained work of a run without saving it again', async () => {
  const origin = makeOrigin();
  const data = tmp('workspaces-data');
  const opened = await runSandbox(
    { data, origin, mirror: origin },
    Effect.gen(function* () {
      const sandbox = yield* Sandbox;
      yield* Effect.scoped(
        Effect.tap(sandbox.checkout({ run: '1', from: 'main' }), work =>
          Effect.sync(() => writeFileSync(join(work.dir, 'b.txt'), 'b\n'))
        )
      );
      const kept = readRef(origin, 'refs/agentgraph/runs/1');
      const found = yield* Effect.scoped(
        Effect.map(sandbox.checkout({ run: '1' }), work => {
          writeFileSync(join(work.dir, 'c.txt'), 'c\n');
          return existsSync(join(work.dir, 'b.txt'));
        })
      );
      return { kept, found };
    })
  );
  expect(opened.found).toBe(true);
  expect(readRef(origin, 'refs/agentgraph/runs/1')).toBe(opened.kept);
});

it('leaves work that already contains the new base as it was', async () => {
  const origin = makeOrigin();
  const status = await runSandbox(
    { data: tmp('workspaces-data'), origin, mirror: origin },
    Effect.scoped(
      Effect.gen(function* () {
        const sandbox = yield* Sandbox;
        const work = yield* sandbox.checkout({ from: 'main' });
        writeFileSync(join(work.dir, 'b.txt'), 'b\n');
        yield* sandbox.moveWorkspace({ work, onto: work.base });
        return yield* readGit(work.git, ['status', '--porcelain']);
      })
    )
  );
  expect(status).toBe('?? b.txt');
});

it('recovers abandoned checkouts when instances first change, not at each open', async () => {
  const origin = makeOrigin();
  const data = tmp('workspaces-data');
  const abandon = async () => {
    const gone = `${spawnSync('true').pid}:0123456789ab`;
    const work = await Effect.runPromise(makeGitCalls({ data, origin }).open({ run: '1', from: 'main', owner: gone }));
    writeFileSync(join(work.dir, 'b.txt'), 'b\n');
    return basename(work.dir);
  };
  const first = await abandon();
  await runSandbox({ data, origin }, Effect.scoped(Effect.flatMap(Sandbox, s => s.checkout({ from: 'main' }))));
  expect(existsSync(join(data, 'cache', 'work', first))).toBe(true);
  const { instancesChanged } = await readPlugins([gitPlugin]);
  await instancesChanged.git!({ data, env: {}, instances: [] });
  expect(existsSync(join(data, 'cache', 'work', first))).toBe(false);
  const mirror = join(data, 'mirror.git');
  expect(git(mirror, 'show', `refs/agentgraph/reaped/${first}:b.txt`)).toBe('b');
  const second = await abandon();
  await instancesChanged.git!({ data, env: {}, instances: [] });
  expect(existsSync(join(data, 'cache', 'work', second))).toBe(true);
});

it('recovers abandoned checkouts in the data folder of every listed instance', async () => {
  const origin = makeOrigin();
  const [own, other] = [tmp('workspaces-data'), tmp('workspaces-data')];
  const gone = `${spawnSync('true').pid}:0123456789ab`;
  const work = await Effect.runPromise(
    makeGitCalls({ data: other, origin }).open({ run: '1', from: 'main', owner: gone })
  );
  const { instancesChanged } = await readPlugins([gitPlugin]);
  const instance = { name: 'other', repo: 'o/r', every: 1, data: other, on: {} };
  await instancesChanged.git!({ data: own, env: {}, instances: [instance] });
  expect(existsSync(work.dir)).toBe(false);
});

it('recovers the other abandoned checkouts past a corrupt one and retries it at the next change', async () => {
  const origin = makeOrigin();
  const data = tmp('workspaces-data');
  const gone = `${spawnSync('true').pid}:0123456789ab`;
  const abandon = async () =>
    basename(
      (await Effect.runPromise(makeGitCalls({ data, origin }).open({ run: '1', from: 'main', owner: gone }))).dir
    );
  const [good, bad] = [await abandon(), await abandon()];
  const opened = join(data, 'plugins', 'git', 'open', `${bad}.json`);
  writeFileSync(opened, '{');
  const { instancesChanged } = await readPlugins([gitPlugin]);
  await instancesChanged.git!({ data, env: {}, instances: [] });
  expect([existsSync(join(data, 'cache', 'work', good)), existsSync(join(data, 'cache', 'work', bad))]).toEqual([
    false,
    true,
  ]);
  rmSync(opened);
  await instancesChanged.git!({ data, env: {}, instances: [] });
  expect(existsSync(join(data, 'cache', 'work', bad))).toBe(false);
});
