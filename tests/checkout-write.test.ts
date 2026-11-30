import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Fiber, Layer, Stream, Struct } from 'effect';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { makeDispatch, makeHandlers } from '../src/dispatch.ts';
import { makeSandbox } from '../src/mirror.ts';
import { readPlugins } from '../src/plugin.ts';
import { makeSubjectHandlers } from '../src/plugins/subjects.ts';
import { writeIssueFile } from '../src/plugins/folder.ts';
import type { Proposal } from '../src/proposal.ts';
import { Runner, Sandbox } from '../src/sandbox.ts';
import { makeProcessArgs } from '../src/serve.ts';
import { makeSubjectsLayer, writeSubject } from '../src/subjects.ts';
import type { Checkout } from '../src/types.ts';
import { git, runInProcess, tmp } from './kit.ts';

type Write = NonNullable<Parameters<typeof makeSubjectHandlers>[0]['write']>;

const makeWork = (): Checkout => ({
  dir: '/work',
  base: 'b1',
  git: { GIT_DIR: '/m', GIT_WORK_TREE: '/work' },
  input: '/in',
});
const proposal: Proposal = { kind: 'comment', body: 'hi' };

const makeTracker = (write: Write) => {
  const handles = makeSubjectHandlers({ write });
  const table = makeHandlers([{ name: 'memo', handles }]);
  const tracker = { plugin: 'memo' };
  return makeSubjectsLayer(
    tracker,
    (subject, operation) =>
      makeDispatch(table, () => ({
        settings: undefined,
        env: {},
        files: { dir: '/unused' },
        log: () => {},
        tracker,
        signal: new AbortController().signal,
      }))('engine', { caller: 'engine', subject, operation }),
    request => Object.hasOwn(handles, request._tag)
  );
};

it('sends the checkout as data and applies the head and published a refused write returns', async () => {
  const work = makeWork();
  let sent: unknown;
  const layer = makeTracker(({ checkout }) => {
    sent = checkout;
    return Effect.succeed({ proposal, ok: false, reason: 'moved', checkout: { head: 'h2', published: 'p2' } });
  });
  const applied = await Effect.runPromise(writeSubject(7, proposal, work).pipe(Effect.provide(layer)));
  expect(sent).toEqual(Struct.omit(makeWork(), ['input']));
  expect(applied).toEqual({ proposal, ok: false, reason: 'moved' });
  expect([work.head, work.published]).toEqual(['h2', 'p2']);
});

it('applies the returned checkout of a write that settles after an interrupt', async () => {
  const work = makeWork();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const layer = makeTracker(() =>
    Effect.promise(async () => {
      entered.resolve();
      await gate.promise;
      return { proposal, ok: true, checkout: { head: 'h3' } };
    })
  );
  const fiber = Effect.runFork(writeSubject(7, proposal, work).pipe(Effect.provide(layer)));
  await entered.promise;
  const stopped = Effect.runPromise(Fiber.interrupt(fiber));
  gate.resolve();
  await stopped;
  expect(work.head).toBe('h3');
});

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

it('pushes twice, rebases and saves on close through a folder tracker served over its socket', async () => {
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
  const sandbox = makeSandbox({ data, origin, mirror: origin, run: runInProcess }).pipe(Layer.provide(runner));
  const branch = 'agentgraph/1';
  const keep = 'refs/agentgraph/saved/1';
  const published: (string | undefined)[] = [];
  const at = (ref: string) => git(dir, '--git-dir', origin, 'rev-parse', ref);
  const old = at('main');
  await Effect.runPromise(
    Effect.gen(function* () {
      const work = yield* (yield* Sandbox).checkout('main', branch, keep);
      const push = (file: string) =>
        Effect.gen(function* () {
          writeFileSync(join(work.dir, file), `${file}\n`);
          const applied = yield* writeSubject(1, { kind: 'push', branch, message: `add ${file}` }, work);
          expect(applied.reason).toBeUndefined();
          published.push(work.published);
        });
      yield* push('b.txt');
      yield* push('c.txt');
      git(seed, 'commit', '-q', '--allow-empty', '-m', 'moved');
      git(seed, 'push', '-q', origin, 'main');
      const rebased = yield* writeSubject(1, { kind: 'rebase', branch, from: old, onto: at('main') }, work);
      expect(rebased.reason).toBeUndefined();
      published.push(work.published);
      writeFileSync(join(work.dir, 'd.txt'), 'd\n');
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(subjects, sandbox)))
  );
  expect(new Set(published).size).toBe(3);
  expect(published.every(p => p && /^[0-9a-f]{40}$/.test(p))).toBe(true);
  expect(git(dir, '--git-dir', origin, 'log', '--format=%s', branch)).toBe('add c.txt\nadd b.txt\nmoved\na');
  expect(git(dir, '--git-dir', origin, 'rev-parse', `${published[2]}^{tree}`)).toBe(at(`${branch}^{tree}`));
  expect(git(dir, '--git-dir', origin, 'log', '-1', '--format=%B', keep)).toContain(`baseline ${published[2]}`);
  expect(git(dir, '--git-dir', origin, 'ls-tree', '--name-only', keep)).toBe('a.txt\nb.txt\nc.txt\nd.txt');
});
