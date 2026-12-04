import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect';
import { expect, it } from 'vitest';
import { indexLock, makeGitWorkspaces } from '../src/plugins/git.ts';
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

const runSandbox = <A, E>(workspaces: Parameters<typeof makeGitWorkspaces>[0], effect: Effect.Effect<A, E, Sandbox>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        makeSandbox({ workspaces: makeGitWorkspaces(workspaces), run: runInProcess }).pipe(
          Layer.provide(Layer.succeed(Runner, { open: () => Effect.succeed({ lines: () => Stream.die('unused') }) }))
        )
      )
    )
  );

const readRef = (origin: string, ref: string) => {
  try {
    return git(origin, 'rev-parse', '--verify', '--quiet', ref);
  } catch {
    return '';
  }
};

it('stops a checkout promptly while it still prepares', async () => {
  const origin = makeOrigin();
  const stopped = await runSandbox(
    { data: tmp('workspaces-data'), origin, auth: Effect.never },
    Effect.gen(function* () {
      const sandbox = yield* Sandbox;
      const fiber = yield* Effect.forkChild(Effect.scoped(sandbox.checkout('main', undefined, '1')));
      yield* Effect.sleep('50 millis');
      return yield* Effect.as(Fiber.interrupt(fiber), true).pipe(
        Effect.timeoutOrElse({ duration: '5 seconds', orElse: () => Effect.succeed(false) })
      );
    })
  );
  expect(stopped).toBe(true);
});

it('writes no attempt after its save was interrupted', async () => {
  const origin = makeOrigin();
  await runSandbox(
    { data: tmp('workspaces-data'), origin, mirror: origin },
    Effect.scoped(
      Effect.gen(function* () {
        const sandbox = yield* Sandbox;
        const work = yield* sandbox.checkout('main', undefined, '1');
        writeFileSync(join(work.dir, 'b.txt'), 'b\n');
        const held = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        yield* Effect.forkChild(
          indexLock.withPermits(1)(Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(gate)))
        );
        yield* Deferred.await(held);
        const save = yield* Effect.forkChild(sandbox.saveWorkspace({ run: '1', workspace: work }));
        yield* Effect.sleep('200 millis');
        yield* Fiber.interrupt(save);
        yield* Deferred.succeed(gate, undefined);
        yield* Effect.sleep('500 millis');
      })
    )
  );
  expect(readRef(origin, 'refs/agentgraph/attempts/1/1')).toBe('');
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
        Effect.tap(sandbox.checkout('main', undefined, '1'), work =>
          Effect.sync(() => writeFileSync(join(work.dir, 'b.txt'), 'b\n'))
        )
      );
      const kept = readRef(origin, 'refs/agentgraph/runs/1');
      const found = yield* Effect.scoped(
        Effect.map(sandbox.checkout(undefined, undefined, '1'), work => {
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
