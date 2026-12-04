import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Deferred, Effect, Exit, Fiber, Layer, Stream } from 'effect';
import { expect, it, vi } from 'vitest';

const blocked = vi.hoisted(() => ({
  path: '',
  reached: Promise.withResolvers<string>(),
  gate: Promise.withResolvers<void>(),
}));
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  const mkdir: typeof fs.mkdir = async (path, options) => {
    if (blocked.path && String(path).includes(blocked.path)) {
      blocked.reached.resolve(String(path));
      await blocked.gate.promise;
    }
    return fs.mkdir(path, options);
  };
  return { ...fs, mkdir, default: { ...fs, mkdir } };
});
import { indexLock, makeGitWorkspaces } from '../src/plugins/git.ts';
import { readGit } from '../src/git.ts';
import { commitPublishedTree } from '../src/plugins/posts.ts';
import { makeSandbox, Runner, Sandbox } from '../src/sandbox.ts';
import { git, runInProcess, tmp } from './kit.ts';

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

type Workspaces = ReturnType<typeof makeGitWorkspaces>;

const runSandbox = <A, E>(
  workspaces: Parameters<typeof makeGitWorkspaces>[0],
  effect: Effect.Effect<A, E, Sandbox>,
  wrap = (w: Workspaces) => w
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        makeSandbox({ workspaces: wrap(makeGitWorkspaces(workspaces)), run: runInProcess }).pipe(
          Layer.provide(Layer.succeed(Runner, { open: () => Effect.succeed({ lines: () => Stream.die('unused') }) }))
        )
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
      auth: Effect.andThen(Deferred.succeed(reached, undefined), Effect.never),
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
    workspaces =>
      Effect.map(workspaces, w => ({
        ...w,
        open: (at, signal) =>
          w.open(at, signal).then(async work => {
            opened.resolve(work.dir);
            await gate.promise;
            return work;
          }),
      }))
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
        const copy = { ...work };
        yield* commitPublishedTree(copy, yield* sandbox.readSnapshot(work), work.base);
        return copy.published;
      })
    )
  );
  expect(published).toBeTruthy();
  expect(git(origin, 'log', '-1', '--format=%B', 'refs/agentgraph/runs/1')).toContain(`baseline ${published}`);
  expect(git(origin, 'log', '-1', '--format=%P', 'refs/agentgraph/runs/1')).toContain(published);
});

it('refuses to close a checkout it did not open', async () => {
  const workspaces = await Effect.runPromise(makeGitWorkspaces({ data: tmp('workspaces-data'), origin: makeOrigin() }));
  await expect(workspaces.close({ work: '/no/such/checkout' })).rejects.toThrow('/no/such/checkout');
});

it('leaves no checkout paths behind when stopped while making them', async () => {
  const origin = makeOrigin();
  blocked.path = '/cache/input/';
  const input = await runSandbox(
    { data: tmp('workspaces-data'), origin, mirror: origin },
    Effect.gen(function* () {
      const sandbox = yield* Sandbox;
      const fiber = yield* Effect.forkChild(Effect.scoped(sandbox.checkout({ run: '1', from: 'main' })));
      const input = yield* Effect.promise(() => blocked.reached.promise);
      yield* Fiber.interrupt(fiber);
      return input;
    })
  );
  blocked.path = '';
  await new Promise(resolve => setTimeout(resolve, 300));
  blocked.gate.resolve();
  await new Promise(resolve => setTimeout(resolve, 300));
  await vi.waitFor(() => expect(existsSync(input)).toBe(false));
});

it('writes no attempt after its save was interrupted', async () => {
  const origin = makeOrigin();
  const { withPermits } = indexLock;
  const exit = await runSandbox(
    { data: tmp('workspaces-data'), origin, mirror: origin },
    Effect.scoped(
      Effect.gen(function* () {
        const sandbox = yield* Sandbox;
        const work = yield* sandbox.checkout({ run: '1', from: 'main' });
        writeFileSync(join(work.dir, 'b.txt'), 'b\n');
        yield* sandbox.saveWorkspace({ run: '1', workspace: work });
        const held = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const reached = yield* Deferred.make<void>();
        yield* Effect.forkChild(
          indexLock.withPermits(1)(Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(gate)))
        );
        yield* Deferred.await(held);
        const spy = vi
          .spyOn(indexLock, 'withPermits')
          .mockImplementation(
            n => self => Effect.andThen(Deferred.succeed(reached, undefined), withPermits.call(indexLock, n)(self))
          );
        const save = yield* Effect.forkChild(sandbox.saveWorkspace({ run: '1', workspace: work }));
        yield* Deferred.await(reached);
        spy.mockRestore();
        yield* Fiber.interrupt(save);
        yield* Deferred.succeed(gate, undefined);
        yield* indexLock.withPermits(1)(Effect.void);
        return yield* Fiber.await(save);
      })
    )
  );
  expect(Exit.hasInterrupts(exit)).toBe(true);
  expect(readRef(origin, 'refs/agentgraph/attempts/1/1')).not.toBe('');
  expect(readRef(origin, 'refs/agentgraph/attempts/1/2')).toBe('');
  expect(git(origin, 'ls-tree', '--name-only', 'refs/agentgraph/runs/1')).toBe('a.txt\nb.txt');
});

it('creates one graph ref when several runs save the same graph at once', async () => {
  const origin = makeOrigin();
  const graph = tmp('workspaces-graph');
  writeFileSync(join(graph, 'graph.yaml'), 'agents: {}\n');
  const trees = await runSandbox(
    { data: tmp('workspaces-data'), origin, mirror: origin },
    Effect.flatMap(Sandbox, s =>
      Effect.all(
        Array.from({ length: 8 }, () => s.writeGraph(graph)),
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
        yield* sandbox.moveWorkspace(work, work.base);
        return yield* readGit(work.git, ['status', '--porcelain']);
      })
    )
  );
  expect(status).toBe('?? b.txt');
});
