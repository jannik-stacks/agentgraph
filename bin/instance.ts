import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { ConfigProvider, Effect, type Layer } from 'effect';
import { readGraphSource, readInstance, runGit, runRepoGit, writeInstance } from '../src/instance.ts';
import { findBranch, findBranchIssue } from '../src/plugins/pulls.ts';
import { findPull } from '../src/plugins/folder.ts';
import { isCommittedGraph } from '../src/mirror.ts';
import type { Instance } from '../src/settings.ts';
import { findSubjects, type Subjects } from '../src/subjects.ts';

export const writeInstanceProvider = (i: Instance, provider: string) => {
  i.provider = provider;
  writeInstance({ ...(readInstance(dirname(i.dir), basename(i.dir)) ?? i), provider });
};

export const whyGraphUncommitted = async (i: Instance, graph: string) => {
  if (!isCommittedGraph(i, graph)) return undefined;
  const listed = await runRepoGit(i.checkout, [
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
    '--',
    '.agentgraph',
  ]);
  const local = new Set(
    listed
      .split('\0')
      .filter(Boolean)
      .map(p => relative('.agentgraph', p))
  );
  const committed = readdirSync(graph, { recursive: true, encoding: 'utf8' }).filter(p =>
    statSync(join(graph, p)).isFile()
  );
  const same = (p: string) => {
    const mine = join(i.checkout, '.agentgraph', p);
    return existsSync(mine) && readFileSync(mine).equals(readFileSync(join(graph, p)));
  };
  return committed.length === local.size && committed.every(p => local.has(p) && same(p))
    ? undefined
    : `.agentgraph/ has uncommitted changes; runs use the committed version on ${i.base}. Commit them, or pass --dir .agentgraph to try them.`;
};

export const formatGraphName = async (i: Instance, graph: string) => {
  if (graph === join(i.checkout, '.agentgraph') && !(await runRepoGit(i.checkout, ['ls-files', '--', '.agentgraph'])))
    return 'graph .agentgraph/ (not in git)';
  if (!isCommittedGraph(i, graph)) return `graph ${graph}`;
  const at = await readGraphSource(i)
    .then(env => runGit(env, ['rev-parse', '--short', `refs/heads/${i.base}`]))
    .catch(() => '');
  return `.agentgraph/ at ${i.base} ${at}`.trim();
};

export const findPullIssue = (
  tracker: Layer.Layer<Subjects>,
  data: string,
  n: number,
  config: ConfigProvider.ConfigProvider
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const pull = findPull(yield* findSubjects(), n, yield* findBranch(data, n));
      return (pull && (yield* findBranchIssue(data, pull.pull.branch))) ?? n;
    }).pipe(Effect.provide(tracker), Effect.provideService(ConfigProvider.ConfigProvider, config))
  );
