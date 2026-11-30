import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { findRepo, readGraphSource, readInstance, runGit, runRepoGit, writeInstance } from '../src/instance.ts';
import { readEngineEnv, readEnvFile } from '../src/main.ts';
import { readConfiguredPlugins, readHostSettings } from '../src/services.ts';
import { isCommittedGraph } from '../src/mirror.ts';
import type { Instance } from '../src/settings.ts';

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

export const readInstanceVerbs = async (argv: string[]) => {
  const head = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv;
  const [data, repo, config, name] = ['data', 'repo', 'config', 'instance'].map(flag => {
    const at = head.findIndex(arg => arg === `--${flag}` || arg.startsWith(`--${flag}=`));
    return at < 0 ? undefined : head[at]!.includes('=') ? head[at]!.slice(flag.length + 3) : head[at + 1];
  });
  const root = await readHostSettings({ data }).then(
    host => host.data,
    () => undefined
  );
  const saved = root && name ? readInstance(root, name) : undefined;
  const checkout = saved && !repo ? saved.checkout : await findRepo(resolve(repo ?? '.'));
  const i = saved ?? (root && checkout ? readInstance(root, name ?? basename(checkout)) : undefined);
  const flags = config ? { AGENTGRAPH_CONFIG: resolve(config) } : {};
  const env = await readEngineEnv([process.env, await readEnvFile(i?.env), flags]);
  return (await readConfiguredPlugins(env.AGENTGRAPH_CONFIG ?? '')).verbs;
};
