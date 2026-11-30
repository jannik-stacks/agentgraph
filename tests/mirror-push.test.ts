import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { expect, it } from 'vitest';
import { makeSandbox } from '../src/mirror.ts';
import { Runner, Sandbox } from '../src/sandbox.ts';
import { git, runInProcess, tmp } from './kit.ts';

const commit = (dir: string, branch: string, text: string) => {
  git(dir, 'checkout', '-q', '-B', branch);
  writeFileSync(join(dir, 'a.txt'), text);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', text);
  return git(dir, 'rev-parse', 'HEAD');
};

const makeRemotes = () => {
  const upstream = tmp('upstream');
  git(upstream, 'init', '-q', '-b', 'main');
  commit(upstream, 'main', 'old');
  const fork = tmp('fork');
  git(fork, 'clone', '-q', upstream, '.');
  const layer = makeSandbox({ data: tmp('data'), origin: upstream, push: fork, run: runInProcess }).pipe(
    Layer.provide(Layer.succeed(Runner, { open: () => Effect.die('unused') } as never))
  );
  const read = (refs: string[]) =>
    Effect.runPromise(
      Effect.flatMap(Sandbox, s => Effect.forEach(refs, ref => Effect.orElseSucceed(s.readHead(ref), () => ''))).pipe(
        Effect.provide(layer)
      )
    );
  return { upstream, fork, read };
};

it('fetches base branches and tags from the origin and agentgraph branches from the push remote only', async () => {
  const { upstream, fork, read } = makeRemotes();
  const main = commit(upstream, 'main', 'new');
  commit(upstream, 'agentgraph/1', 'theirs');
  const ours = commit(fork, 'agentgraph/1', 'ours');
  git(fork, 'tag', 'fork-tag');
  expect(await read(['main', 'agentgraph/1', 'fork-tag'])).toEqual([main, ours, '']);
});

it('prunes an agentgraph branch the push remote deleted', async () => {
  const { fork, read } = makeRemotes();
  const work = commit(fork, 'agentgraph/7', 'work');
  const before = await read(['agentgraph/7']);
  git(fork, 'checkout', '-q', 'main');
  git(fork, 'branch', '-q', '-D', 'agentgraph/7');
  expect([before, await read(['agentgraph/7'])]).toEqual([[work], ['']]);
});
