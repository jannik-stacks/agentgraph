import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, relative, resolve, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect, type Layer, Schema } from 'effect';
import { parse, stringify } from 'yaml';
import { InstanceFile, type Instance } from './settings.ts';
import { readDirOrEmpty, readOrUndefined } from './read.ts';
import { getCachePath } from './env.ts';
import { findBranchPull, Tracker } from './tracker.ts';
import { gitIdentity, makeHostEnv, readGit } from './git.ts';
import type { JsonValue } from './meta.ts';
import { formatShellWord } from './status.ts';
import { fileStore, Store, writeFileAtomic } from './store.ts';
import { startRun } from './run/start.ts';
import { type RunRecord } from './types.ts';

export const runGit = (env: Record<string, string>, args: string[], codes: number[] = [], input?: Uint8Array) =>
  Effect.runPromise(readGit(env, args, { codes, ...(input && { input }) }));
export const runRepoGit = (repo: string, args: string[], codes?: number[]) => runGit({}, ['-C', repo, ...args], codes);
const origin = (i: Pick<Instance, 'tracker'>) => join(i.tracker, 'origin.git');
export const runTrackerGit = (i: Pick<Instance, 'tracker'>, args: string[], codes?: number[]) =>
  runGit({ GIT_DIR: origin(i) }, args, codes);
export const isAncestor = async (i: Pick<Instance, 'tracker'>, a: string, b: string) =>
  (await runTrackerGit(i, ['merge-base', a, b], [1])) === a;

export const readRealPath = (path: string): string => {
  try {
    return realpathSync(path);
  } catch (e) {
    readOrUndefined(e);
    const parent = dirname(resolve(path));
    return parent === resolve(path) ? parent : join(readRealPath(parent), basename(path));
  }
};

export const findRepo = (from: string) =>
  runRepoGit(from, ['rev-parse', '--show-toplevel']).then(
    top => top || undefined,
    () => undefined
  );

const readOwner = (repo: string) => {
  try {
    return execFileSync('git', ['-C', repo, 'config', 'user.name'], { encoding: 'utf8', env: makeHostEnv() })
      .trim()
      .replaceAll(',', ' ');
  } catch {
    return undefined;
  }
};

const readBranch = async (repo: string) => {
  const head = await runRepoGit(repo, ['symbolic-ref', '--short', '-q', 'HEAD'], [1]);
  if (head) return head;
  const remote = await runRepoGit(repo, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'], [1, 128]);
  return remote.replace(/^origin\//, '') || 'main';
};

export const writeInstance = ({ dir, data: _data, tracker: _tracker, trackerName, ...record }: Instance) =>
  writeFileAtomic(join(dir, 'instance.yaml'), stringify({ ...record, ...(trackerName && { tracker: trackerName }) }));

export const readInstance = (root: string, name: string): Instance | undefined => {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) throw new Error('instance name must be one path component');
  const dir = join(resolve(root), name);
  const file = join(dir, 'instance.yaml');
  if (!existsSync(file)) return undefined;
  const { tracker: trackerName, ...own } = Schema.decodeUnknownSync(InstanceFile, { onExcessProperty: 'error' })(
    parse(readFileSync(file, 'utf8'))
  );
  return {
    ...own,
    checkout: readRealPath(resolve(dir, own.checkout)),
    ...(own.graph !== undefined && { graph: resolve(dir, own.graph) }),
    ...(own.env !== undefined && { env: resolve(dir, own.env) }),
    ...(trackerName && { trackerName }),
    dir,
    tracker: join(dir, 'tracker'),
    data: join(dir, 'data'),
  };
};

export const writeInstanceProvider = (i: Instance, provider: string) => {
  i.provider = provider;
  writeInstance({ ...(readInstance(dirname(i.dir), basename(i.dir)) ?? i), provider });
};

export const findInstances = (root: string) =>
  readDirOrEmpty(root).flatMap(name => {
    const file = join(root, name, 'instance.yaml');
    if (!existsSync(file)) return [];
    try {
      return readInstance(root, name) ?? [];
    } catch (e) {
      console.error(`skipping ${file}: ${String(e).split('\n')[0]}`);
      return [];
    }
  });

export const readPickedInstance = async (root: string, name: string | undefined, creating: boolean) => {
  const found = name === undefined ? undefined : readInstance(root, name);
  if (found || creating || name === undefined) return found;
  const names = findInstances(root).map(i => basename(i.dir));
  throw new Error(
    `no instance ${name} under ${root}${names.length ? `; it holds ${names.join(', ')}` : ''}. Pass --repo <dir> to create it`
  );
};

const isInside = (dir: string, path: string) => {
  const inside = relative(dir, path);
  return inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
};

const isOtherInstance = (root: string, name: string, checkout: string) => {
  try {
    const at = readInstance(root, name)?.checkout;
    return at !== undefined && at !== checkout;
  } catch {
    return false;
  }
};

export const ensureInstance = async (
  root: string,
  picked: string | undefined,
  checkout: string,
  base?: string,
  readonly?: boolean
) => {
  const real = realpathSync(checkout);
  const common = readRealPath(await runRepoGit(real, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const assertOutside = (path: string) => {
    if ([real, common].some(dir => isInside(dir, readRealPath(path))))
      throw new Error(
        `the data dir ${path} is inside ${real}; pass --data or set AGENTGRAPH_DATA to a folder outside it`
      );
  };
  assertOutside(root);
  const name = picked ?? basename(checkout);
  const found = readInstance(root, name);
  const unknown = (found || picked ? [] : readDirOrEmpty(root)).filter(
    n =>
      n !== name &&
      n !== 'logs' &&
      statSync(join(root, n), { throwIfNoEntry: false })?.isDirectory() &&
      !isOtherInstance(root, n, real)
  );
  if (unknown.length)
    throw new Error(
      `${root} has no instance ${name} but holds ${unknown.join(', ')}; pass --instance <name> to use one, or --instance ${name} --repo ${formatShellWord(checkout)} to make it`
    );
  const dir = join(resolve(root), name);
  if (found && found.checkout !== real) throw new Error(`instance ${name} belongs to ${found.checkout}, not ${real}`);
  const paths = [dir, found?.data ?? join(dir, 'data'), origin(found ?? { tracker: join(dir, 'tracker') })];
  paths.forEach(assertOutside);
  if (found && (!base || base === found.base) && (!readonly || found.readonly)) return { ...found, made: false };
  const named = found ? found.owner : readOwner(real);
  const i: Instance = found
    ? { ...found, base: base ?? found.base, ...(readonly && { readonly }) }
    : {
        dir,
        checkout: real,
        base: base ?? (await readBranch(real)),
        owner: named ?? userInfo().username,
        tracker: join(dir, 'tracker'),
        data: join(dir, 'data'),
        exported: {},
        loop: false,
        ...(readonly && { readonly }),
      };
  await mkdir(i.data, { recursive: true, mode: 0o700 });
  paths.forEach(assertOutside);
  if (!found) await runGit({}, ['init', '-q', '--bare', '-b', i.base, origin(i)]);
  if (existsSync(origin(i))) await runTrackerGit(i, ['symbolic-ref', 'HEAD', `refs/heads/${i.base}`]);
  writeInstance(i);
  return { ...i, made: !found, ...(!named && { unnamed: true }) };
};

export const ensureBase = async (i: Instance): Promise<string | undefined> => {
  const mirror = 'refs/agentgraph/repo';
  await runTrackerGit(i, [
    'fetch',
    '-q',
    '--no-tags',
    '--no-write-fetch-head',
    i.checkout,
    `+refs/heads/${i.base}:${mirror}`,
  ]);
  const theirs = await runTrackerGit(i, ['rev-parse', mirror]);
  const ours = await runTrackerGit(i, ['rev-parse', '-q', '--verify', `refs/heads/${i.base}`], [1]);
  if (!ours || (await isAncestor(i, ours, theirs))) {
    await runTrackerGit(i, ['update-ref', `refs/heads/${i.base}`, theirs, ours]);
    return undefined;
  }
  if (await isAncestor(i, theirs, ours)) return undefined;
  return [
    `${i.base} moved both in ${i.checkout} (${theirs.slice(0, 7)}) and in agentgraph (${ours.slice(0, 7)}).`,
    `Merge agentgraph's ${i.base} into yours with \`git merge ${ours}\`, or reset it in your repo, then try again.`,
  ].join('\n');
};

const readGraphSource = async (i: Instance) => ({
  GIT_DIR: existsSync(origin(i)) ? origin(i) : await runRepoGit(i.checkout, ['rev-parse', '--absolute-git-dir']),
});

export const ensureGraph = async (i: Instance, flag = i.graph) => {
  const env = flag ? {} : await readGraphSource(i);
  if (!flag && !existsSync(origin(i))) await runGit(env, ['rev-parse', '--verify', `refs/heads/${i.base}`]);
  const tree = flag
    ? undefined
    : await runGit(env, ['rev-parse', '-q', '--verify', `refs/heads/${i.base}:.agentgraph`], [1, 128]);
  if (!tree) {
    const dir = flag ? resolve(flag) : join(i.checkout, '.agentgraph');
    if (existsSync(dir)) return dir;
    const example = fileURLToPath(new URL('../examples/starter', import.meta.url));
    throw new Error(
      `no graph found. Copy an example into this folder first:\n  cp -R ${formatShellWord(example)} ${formatShellWord(dir)}`
    );
  }
  const dir = getCachePath(i.data, 'graphs', tree);
  if (existsSync(dir)) return dir;
  const linked = (await runGit(env, ['ls-tree', '-r', tree])).split('\n').filter(l => /^(120000|160000) /.test(l));
  if (linked.length)
    throw new Error(`.agentgraph holds links or submodules: ${linked.map(l => l.split('\t')[1]).join(', ')}`);
  const draft = `${dir}.${randomUUID()}`;
  const index = { ...env, GIT_INDEX_FILE: `${draft}.index`, GIT_WORK_TREE: draft };
  await mkdir(draft, { recursive: true });
  try {
    await runGit(index, ['read-tree', tree]);
    await runGit(index, ['checkout-index', '-a']);
    await rename(draft, dir).catch(e => {
      if (!['EEXIST', 'ENOTEMPTY'].includes(e.code)) throw e;
    });
  } finally {
    await rm(draft, { recursive: true, force: true });
    await rm(index.GIT_INDEX_FILE, { force: true });
  }
  return dir;
};

export const ensureInstanceGraph = async (i: Instance, flag?: string) => {
  if (!flag && !i.graph && existsSync(origin(i))) {
    const why = await ensureBase(i);
    if (why) throw new Error(why);
  }
  return ensureGraph(i, flag);
};

export const isCommittedGraph = (i: Instance, graph: string) => graph.startsWith(getCachePath(i.data, 'graphs'));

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

const readRuns = (data: string) =>
  Effect.runPromise(Effect.flatMap(Store, s => s.list()).pipe(Effect.provide(fileStore(data))));

export const findPull = async (tracker: Layer.Layer<Tracker>, data: string, n: number) => {
  const [issues, runs] = await Promise.all([
    Effect.runPromise(Effect.flatMap(Tracker, t => t.issues()).pipe(Effect.provide(tracker))),
    readRuns(data),
  ]);
  const own = issues.find(t => t.number === n && t.pull);
  const branch = runs
    .filter(r => r.issue === n && r.checkout?.branch)
    .toSorted((a, b) => a.started.localeCompare(b.started))
    .at(-1)?.checkout?.branch;
  return findBranchPull(own ? [own] : issues, own?.pull?.branch ?? branch);
};

export const findBranchIssue = async (data: string, branch: string) =>
  (await readRuns(data)).find(r => r.checkout?.branch === branch)?.issue;

export const findPullIssue = async (tracker: Layer.Layer<Tracker>, data: string, n: number) => {
  const pull = await findPull(tracker, data, n);
  return (pull && (await findBranchIssue(data, pull.pull.branch))) ?? n;
};

const commitPatch = async (i: Pick<Instance, 'tracker'>, base: string, patch: string) => {
  const index = { GIT_DIR: origin(i), GIT_INDEX_FILE: join(tmpdir(), `agentgraph-import-${randomUUID()}.index`) };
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
  o: { version: string; from?: string; issue?: string; input?: JsonValue; plugin?: string; job?: string }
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
      engine: {
        origin: { plugin: o.plugin ?? 'agi', version: o.version, job: o.job ?? 'import', input: o.input ?? null },
      },
    },
  };
  await Effect.runPromise(startRun(run).pipe(Effect.provide(fileStore(i.data))));
  return id;
};
