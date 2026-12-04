import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { expect, it } from 'vitest';
import { makeGitWorkspaces } from '../src/plugins/git.ts';
import { makeSandbox, Runner, Sandbox } from '../src/sandbox.ts';
import { git, runInProcess, tmp } from './kit.ts';

const emptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const commit = (dir: string, branch: string, text: string) => {
  const hash = git(dir, 'commit-tree', emptyTree, '-m', text);
  git(dir, 'update-ref', `refs/heads/${branch}`, hash);
  return hash;
};

const makeRemotes = () => {
  const data = tmp('data');
  const upstream = tmp('upstream');
  git(upstream, 'init', '-q', '--bare', '-b', 'main');
  commit(upstream, 'main', 'old');
  const fork = tmp('fork');
  git(fork, 'init', '-q', '--bare', '-b', 'main');
  git(fork, 'fetch', '-q', upstream, 'main:main');
  const layer = makeSandbox({
    workspaces: makeGitWorkspaces({ data, origin: upstream, push: fork }),
    run: runInProcess,
  }).pipe(Layer.provide(Layer.succeed(Runner, { open: () => Effect.die('unused') } as never)));
  const read = (refs: string[]) =>
    Effect.runPromise(
      Effect.flatMap(Sandbox, s => Effect.forEach(refs, ref => Effect.orElseSucceed(s.readHead(ref), () => ''))).pipe(
        Effect.provide(layer)
      )
    );
  const inMirror = (ref: string) => {
    try {
      return git(join(data, 'mirror.git'), 'rev-parse', '--verify', '--quiet', ref);
    } catch {
      return '';
    }
  };
  return { upstream, fork, read, inMirror };
};

it('fetches base branches and tags from the origin and agentgraph branches from the push remote only', async () => {
  const { upstream, fork, read, inMirror } = makeRemotes();
  const main = commit(upstream, 'main', 'new');
  commit(upstream, 'agentgraph/1', 'theirs');
  const ours = commit(fork, 'agentgraph/1', 'ours');
  git(fork, 'tag', 'fork-tag', ours);
  expect(await read(['main'])).toEqual([main]);
  expect(
    ['agentgraph/1', 'fork-tag'].map(ref => inMirror(`refs/${ref === 'fork-tag' ? 'tags' : 'heads'}/${ref}`))
  ).toEqual([ours, '']);
});

it('prunes an agentgraph branch the push remote deleted', async () => {
  const { fork, read } = makeRemotes();
  const work = commit(fork, 'agentgraph/7', 'work');
  const before = await read(['agentgraph/7']);
  git(fork, 'branch', '-q', '-D', 'agentgraph/7');
  expect([before, await read(['agentgraph/7'])]).toEqual([[work], ['']]);
});
