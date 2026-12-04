import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { Effect } from 'effect';
import { gitIdentity } from '../src/git.ts';
import {
  findRepo,
  readGraphSource,
  readInstance,
  runGit,
  runRepoGit,
  runTrackerGit,
  writeInstance,
} from '../src/instance.ts';
import type { JsonValue, PluginMetadata } from '../src/meta.ts';
import { startRun } from '../src/run/start.ts';
import { fileStore } from '../src/store.ts';
import type { RunRecord } from '../src/types.ts';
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

const commitPatch = async (i: Pick<Instance, 'tracker'>, base: string, patch: string) => {
  const index = {
    GIT_DIR: join(i.tracker, 'origin.git'),
    GIT_INDEX_FILE: join(tmpdir(), `agentgraph-import-${randomUUID()}.index`),
  };
  try {
    await runGit(index, ['read-tree', base]);
    await runGit(index, ['apply', '--cached', patch]);
    const tree = await runGit(index, ['write-tree']);
    return await runGit(index, [...gitIdentity, 'commit-tree', tree, '-p', base, '-m', 'Imported change']);
  } finally {
    await rm(index.GIT_INDEX_FILE, { force: true });
  }
};

export const writeImportedRun = async (
  i: Pick<Instance, 'checkout' | 'tracker' | 'data'>,
  change: string,
  o: {
    version: string;
    from?: string;
    issue?: string;
    input?: JsonValue;
    plugin?: string;
    job?: string;
    meta?: PluginMetadata;
  }
) => {
  const at = new Date().toISOString();
  const id = `import-${at.replace(/\D/g, '')}-${randomUUID().slice(0, 4)}`;
  const patch = existsSync(change) && statSync(change).isFile() ? resolve(change) : undefined;
  const commit = patch ? undefined : await runRepoGit(i.checkout, ['rev-parse', '--verify', `${change}^{commit}`]);
  const from = o.from ?? (commit ? `${commit}^` : 'HEAD');
  const base = await runRepoGit(i.checkout, ['rev-parse', '--verify', `${from}^{commit}`]);
  for (const sha of commit ? [base, commit] : [base])
    await runTrackerGit(i, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', i.checkout, sha]);
  await runTrackerGit(i, [
    'update-ref',
    `refs/agentgraph/runs/${id}`,
    commit ?? (await commitPatch(i, base, patch!)),
    '',
  ]);
  const [title, ...body] = o.issue ? readFileSync(o.issue, 'utf8').trim().split('\n') : [];
  const run: RunRecord = {
    id,
    workflow: 'import',
    step: 'import',
    status: 'done',
    tries: 0,
    rounds: {},
    sessions: {},
    ...(title && { title, body: body.join('\n').trim() }),
    startCommit: base,
    started: at,
    ended: at,
    meta: {
      ...o.meta,
      engine: {
        origin: { plugin: o.plugin ?? 'agi', version: o.version, job: o.job ?? 'import', input: o.input ?? null },
      },
    },
  };
  await Effect.runPromise(startRun(run).pipe(Effect.provide(fileStore(i.data))));
  return id;
};
