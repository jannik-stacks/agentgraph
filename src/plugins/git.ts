import { randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Cause, Effect, Exit, Schema, type Scope, Semaphore } from 'effect';
import type { Rpc } from 'effect/rpc';
import { definePlugin, type RequestContext } from '../define.ts';
import { CheckoutCredential, FindSubjects, ReadCheckoutToken, ReadTracker } from '../subjects.ts';
import { readIssueNumber } from '../event.ts';
import { type Issue } from './events.ts';
import { branchPrefix, gitIdentity, hostGit, isAgentBranch, readGit } from '../git.ts';
import { createLock, isOwnerRunning, LockHeldError } from '../owner.ts';
import { makePluginFiles } from '../plugin.ts';
import { readDirOrEmpty, readOrUndefined, readSyncOrUndefined } from '../read.ts';
import type { Sandbox } from '../sandbox.ts';
import { engine, Refused } from '../requests.ts';
import { isOnSubject, type Run } from '../record.ts';
import { type Checkout } from '../types.ts';
import { type SandboxError, makeInfraError } from '../exec.ts';
import { isRunDone, isTemplateBranch } from '../workflow.ts';
import { takeRunDrafts, makeDraftTool } from './drafts.ts';
import * as push from './git/push.ts';
import * as requests from './git/requests.ts';
import { OpenCheckout, CloseCheckout } from './git/workspace.ts';

export const writeCheckoutOwner = (dir: string, owner: string) => {
  mkdirSync(dirname(dir), { recursive: true });
  writeFileSync(`${dir}.owner`, owner);
};

export const getCachePath = (data: string, ...parts: string[]) => join(data, 'cache', ...parts);

export const getCheckoutPaths = (data: string, id: string) => {
  const dir = getCachePath(data, 'work', id);
  return {
    dir,
    owner: `${dir}.owner`,
    index: getCachePath(data, 'index', id),
    input: getCachePath(data, 'input', id),
    scratch: getCachePath(data, 'scratch', id),
  };
};

export const findDeadCheckouts = (data: string) => {
  const work = getCachePath(data, 'work');
  const ids = readDirOrEmpty(work).filter(n => !n.endsWith('.owner') && !n.endsWith('.failed'));
  return ids.filter(id => {
    if (existsSync(join(work, `${id}.failed`))) return false;
    const owner = join(work, `${id}.owner`);
    try {
      return !isOwnerRunning(readFileSync(owner, 'utf8').trim(), statSync(owner).mtimeMs);
    } catch (e) {
      return readOrUndefined(e) ?? true;
    }
  });
};

const Opened = Schema.Struct({
  dir: Schema.String,
  mirror: Schema.optionalKey(Schema.String),
  keep: Schema.optionalKey(Schema.String),
  saved: Schema.optionalKey(Schema.String),
  rev: Schema.optionalKey(Schema.String),
});

const getOpenedPath = (data: string, id: string) => join(makePluginFiles(data, 'git').dir, 'open', `${id}.json`);

const writeOpened = (data: string, opened: typeof Opened.Type) => {
  const path = getOpenedPath(data, basename(opened.dir));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(opened));
};

const readOpened = (data: string, id: string) => {
  const text = readSyncOrUndefined(() => readFileSync(getOpenedPath(data, id), 'utf8'));
  return text === undefined ? undefined : Schema.decodeUnknownSync(Schema.fromJsonString(Opened))(text);
};

export const readWorktreeAdmin = (mirror: string, dir: string) => {
  const file = join(dir, '.git');
  if (!lstatSync(file).isFile()) throw new Error('unsafe checkout pointer');
  const pointer = readFileSync(file, 'utf8');
  const admin = resolve(dir, pointer.slice('gitdir: '.length).trim());
  const expected = join(realpathSync(mirror), 'worktrees', basename(admin));
  if (!pointer.startsWith('gitdir: ') || realpathSync(admin) !== expected)
    throw new Error(`worktree admin dir ${admin} is not ${expected}`);
  return admin;
};

export const readMirrorBranches = (git: string, format = '%(refname:strip=2)') =>
  Effect.suspend(() =>
    existsSync(git)
      ? Effect.map(readGit({ GIT_DIR: git }, ['branch', '--list', `--format=${format}`]), out =>
          out.split('\n').filter(Boolean)
        )
      : Effect.succeed([])
  );

export const addGraphArgs = ['add', '-A', '--', '.', ':(exclude,glob)**/node_modules/**'];

export const ensureGraphRef = (git: string, dir: string) => {
  const env = { GIT_DIR: git, GIT_WORK_TREE: dir, GIT_INDEX_FILE: join(tmpdir(), `agentgraph-graph-${randomUUID()}`) };
  return Effect.gen(function* () {
    yield* hostGit(env, addGraphArgs);
    const tree = yield* readGit(env, ['write-tree']);
    const ref = `refs/agentgraph/graphs/${tree}`;
    yield* hostGit(env, ['update-ref', ref, tree, '']).pipe(
      Effect.catch(e =>
        Effect.flatMap(readGit(env, ['rev-parse', ref]), at => (at === tree ? Effect.void : Effect.fail(e)))
      )
    );
    return tree;
  }).pipe(Effect.ensuring(Effect.promise(() => rm(env.GIT_INDEX_FILE, { force: true }))));
};

const takeLock = (path: string): Effect.Effect<void, SandboxError, Scope.Scope> =>
  Effect.flatMap(
    Effect.acquireRelease(
      Effect.tryPromise({
        try: () => createLock(path).catch(e => (e instanceof LockHeldError ? undefined : Promise.reject(e))),
        catch: e => makeInfraError(`${path}: ${String(e)}`),
      }),
      release => Effect.promise(async () => release?.())
    ),
    release => (release ? Effect.void : Effect.andThen(Effect.sleep('50 millis'), takeLock(path)))
  );

export const useIndexLock = <A, E, R>(
  git: { GIT_DIR?: string; GIT_INDEX_FILE?: string },
  effect: Effect.Effect<A, E, R>
) =>
  Effect.scoped(
    Effect.andThen(takeLock(`${git.GIT_INDEX_FILE ?? join(git.GIT_DIR ?? '.', 'index')}.write.lock`), effect)
  );

const writeCheckoutTree = ({ git }: Pick<Checkout, 'git'>) =>
  useIndexLock(git, Effect.andThen(hostGit(git, ['add', '-A']), readGit(git, ['write-tree'])));

const mergeTreeOnto = (work: Pick<Checkout, 'git'>, onto: string, head: string, base?: string) =>
  Effect.map(
    readGit(
      work.git,
      [
        'merge-tree',
        '--write-tree',
        '--name-only',
        '--no-messages',
        ...(base ? [`--merge-base=${base}`] : []),
        onto,
        head,
      ],
      { codes: [1] }
    ),
    out => {
      const [to = '', ...files] = out.split('\n');
      return { to, files: files.filter(Boolean) };
    }
  );

const writeCommit = (git: Checkout['git'], tree: string, parents: (string | undefined)[], message: string) =>
  readGit(git, [...gitIdentity, 'commit-tree', tree, ...parents.flatMap(p => (p ? ['-p', p] : [])), '-m', message]);

const readDiff = (work: Checkout, from: string, to?: string, names?: boolean) =>
  Effect.flatMap(to ? Effect.succeed(to) : writeCheckoutTree(work), to =>
    readGit(work.git, [
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--text',
      ...(names ? ['--name-only'] : []),
      from,
      to,
    ])
  );

const readChangeId = (work: Checkout, from: string, to: string) =>
  Effect.gen(function* () {
    const diff = yield* readDiff(work, from, to);
    return (yield* readGit(work.git, ['patch-id', '--stable'], { input: `${diff}\n` })).split(' ')[0]!;
  });

const isAncestor = (work: Checkout, a: string, b: string) =>
  Effect.isSuccess(hostGit(work.git, ['merge-base', '--is-ancestor', a, b]));

const publishedRef = 'refs/worktree/published';
const readWorktreeGit = (work: Pick<Checkout, 'dir' | 'git'>) => {
  const admin = join(work.git.GIT_DIR, 'worktrees', basename(work.dir));
  return existsSync(admin) ? { ...work.git, GIT_DIR: admin } : work.git;
};

const readPublishedCommit = (work: Pick<Checkout, 'dir' | 'git'>) =>
  readGit(readWorktreeGit(work), ['rev-parse', '--verify', '-q', publishedRef]).pipe(Effect.orElseSucceed(() => ''));

const getCheckoutGit = (mirror: string, { dir, index }: ReturnType<typeof getCheckoutPaths>) => ({
  GIT_DIR: mirror,
  GIT_WORK_TREE: dir,
  GIT_INDEX_FILE: index,
});

const commitCheckout = (
  work: Pick<Checkout, 'git'> & { tree?: string },
  name: string,
  old: string,
  parents: (string | undefined)[],
  message = name
) =>
  Effect.gen(function* () {
    const commit = yield* writeCommit(work.git, work.tree ?? (yield* writeCheckoutTree(work)), parents, message);
    yield* hostGit(work.git, ['update-ref', name, commit, old]);
  });

export const commitCheckoutOnce = (git: Checkout['git'], name: string, parents: (string | undefined)[]) =>
  Effect.gen(function* () {
    if (yield* Effect.isSuccess(hostGit(git, ['rev-parse', '--verify', '--quiet', name]))) return;
    yield* commitCheckout({ git }, name, '', parents);
  });

const workspaceCalls = {
  saveWorkspace: ({ run, work, tree }) =>
    Effect.gen(function* () {
      const attempts = `refs/agentgraph/attempts/${run}/`;
      const count = (yield* readGit(work.git, ['rev-parse', `--glob=${attempts}*`])).split('\n').filter(Boolean).length;
      yield* commitCheckout({ ...work, ...(tree && { tree }) }, `${attempts}${count + 1}`, '', [
        work.head ?? work.base,
        work.saved,
        work.published,
      ]);
    }),
  readSnapshot: ({ work, at }) => (at ? readGit(work.git, ['rev-parse', `${at}^{tree}`]) : writeCheckoutTree(work)),
  restoreWorkspace: ({ work, to }) =>
    Effect.asVoid(
      Effect.andThen(hostGit(work.git, ['read-tree', '-u', '--reset', to]), hostGit(work.git, ['clean', '-fdq']))
    ),
  moveWorkspace: ({ work, onto, head, since }) =>
    Effect.gen(function* () {
      if (since === undefined && (yield* isAncestor(work, onto, head ?? work.head ?? work.base)))
        return { from: onto, files: [], same: true };
      const tip =
        head ?? (yield* writeCommit(work.git, yield* writeCheckoutTree(work), [work.head ?? work.base], 'Saved work'));
      const common = yield* readGit(work.git, ['merge-base', tip, onto]);
      const kept =
        since !== undefined && (yield* isAncestor(work, since, tip)) && (yield* isAncestor(work, common, since));
      const from = kept ? since : common;
      const { to, files } = yield* mergeTreeOnto(work, onto, tip, kept ? since : undefined);
      if (head === undefined || files.length === 0) yield* hostGit(work.git, ['read-tree', '-u', '--reset', to]);
      const same = from === onto || (yield* readChangeId(work, from, tip)) === (yield* readChangeId(work, onto, to));
      return { from, files, same };
    }),
  readDiff: ({ work, from, to, names }) => readDiff(work, from, to, names),
  readLog: ({ work, from, to }) => readGit(work.git, ['log', '--no-decorate', '--format=%h %s%n%b', `${from}..${to}`]),
  readSavedWork: ({ work }) =>
    Effect.gen(function* () {
      if (!work.saved) return undefined;
      const message = yield* readGit(work.git, ['log', '-1', '--format=%B', work.saved]);
      const from =
        /^baseline ([0-9a-f]{40,64})$/m.exec(message)?.[1] ??
        (yield* readGit(work.git, ['rev-parse', `${work.saved}^`]));
      const onto = work.head ?? work.base;
      const tree = yield* writeCheckoutTree(work);
      if (from === onto || tree === (yield* readGit(work.git, ['rev-parse', `${onto}^{tree}`]))) return undefined;
      return { from, head: yield* writeCommit(work.git, tree, [from], 'Saved work') };
    }),
} satisfies Partial<Omit<Sandbox['Service'], 'open'>>;

const whyUnpushable = (path: string, modes: string[]) =>
  modes.some(mode => !['100644', '100755', '000000'].includes(mode))
    ? `${path} has mode ${modes.join(' to ')}; only regular files can be pushed`
    : /^\.github\//i.test(path) || /(^|\/)\.git(\/|$)/i.test(path)
      ? `${path} is under .github/ or .git/`
      : undefined;

const pushCalls = {
  readPublished: ({ work }) =>
    Effect.flatMap(readPublishedCommit(work), commit =>
      commit
        ? Effect.map(readGit(work.git, ['log', '-1', '--format=%T %b', commit]), out => {
            const [tree = '', sha = ''] = out.split(' ');
            return { tree, sha };
          })
        : Effect.succeed(undefined)
    ),
  writePushTree: ({ work, from }) =>
    useIndexLock(
      work.git,
      Effect.gen(function* () {
        const base = yield* readGit(work.git, ['rev-parse', `${from}^{tree}`]);
        yield* hostGit(work.git, ['add', '-A']);
        const tree = yield* readGit(work.git, ['write-tree']);
        const held = (yield* readGit(work.git, [
          'diff-tree',
          '-r',
          '--name-only',
          '--no-renames',
          base,
          tree,
          '--',
          '.github',
        ]))
          .split('\n')
          .filter(Boolean);
        if (!held.length) return { from: base, tree, held };
        yield* hostGit(work.git, ['reset', '-q', base, '--', '.github']);
        return { from: base, tree: yield* readGit(work.git, ['write-tree']), held };
      })
    ),
  readChanges: ({ work, from, to }) =>
    Effect.gen(function* () {
      const fields = (yield* hostGit(work.git, ['diff-tree', '-r', '-z', '--no-renames', '--no-abbrev', from, to]))
        .toString('utf8')
        .split('\0');
      const changes: { path: string; mode: string; sha: string | null; content?: string }[] = [];
      const problems: string[] = [];
      for (let i = 0; i + 1 < fields.length; i += 2) {
        const [oldMode, newMode, oldSha, newSha] = fields[i]!.slice(1).split(' ') as [string, string, string, string];
        const path = fields[i + 1]!;
        const problem = whyUnpushable(path, [oldMode, newMode]);
        if (problem) problems.push(problem);
        else if (newMode === '000000') changes.push({ path, mode: oldMode, sha: null });
        else if (oldSha === newSha) changes.push({ path, mode: newMode, sha: newSha });
        else {
          const content = (yield* hostGit(work.git, ['cat-file', 'blob', newSha])).toString('base64');
          changes.push({ path, mode: newMode, sha: newSha, content });
        }
      }
      return { changes, problems };
    }),
  writePublished: ({ work, tree, head }) =>
    Effect.gen(function* () {
      const was = yield* readPublishedCommit(work);
      const commit = yield* writeCommit(work.git, tree, [], `Published work\n\n${head}`);
      yield* hostGit(readWorktreeGit(work), ['update-ref', publishedRef, commit, was]);
      return commit;
    }),
  readCommits: ({ work, from, to }) =>
    Effect.gen(function* () {
      const merges = !!(yield* readGit(work.git, ['rev-list', '--merges', `${from}..${to}`]));
      const shas = (yield* readGit(work.git, ['rev-list', '--reverse', '--no-merges', `${from}..${to}`]))
        .split('\n')
        .filter(Boolean);
      const commits = yield* Effect.forEach(shas, sha =>
        Effect.map(readGit(work.git, ['log', '-1', '--format=%B', sha]), message => ({ sha, message }))
      );
      return { merges, commits };
    }),
  mergeTree: ({ work, onto, head, base }) => mergeTreeOnto(work, onto, head, base),
  writeRebasedTree: ({ work, tree }) =>
    Effect.gen(function* () {
      yield* hostGit(work.git, ['read-tree', '-u', '--reset', tree]);
      const was = yield* readPublishedCommit(work);
      if (was) yield* hostGit(readWorktreeGit(work), ['update-ref', '-d', publishedRef, was]);
    }),
} satisfies {
  [K in keyof typeof push]: (
    input: Rpc.Payload<(typeof push)[K]>
  ) => Effect.Effect<Rpc.Success<(typeof push)[K]>, SandboxError>;
};

const readFetchEnv = (token: unknown) =>
  Schema.decodeUnknownEffect(CheckoutCredential, { onExcessProperty: 'error' })(token).pipe(
    Effect.mapError(e => makeInfraError(`checkout.token: ${e.message}`)),
    Effect.map(({ url, header }) => ({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `http.${url}.extraheader`,
      GIT_CONFIG_VALUE_0: header,
    }))
  );

const fetched = ['+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*', '+HEAD:refs/remotes/origin/HEAD'];

export const removeMirrorBranch = (
  git: string,
  branch: string,
  base: string | undefined,
  head: string | undefined,
  data: string
) =>
  Effect.gen(function* () {
    if (!existsSync(git)) return;
    const env = { GIT_DIR: git };
    const ref = `refs/heads/${branch}`;
    if (yield* readGit(env, ['symbolic-ref', '--quiet', ref], { codes: [1] }))
      return yield* Effect.logWarning(`1 skipped cleanup ${branch}: symbolic ref`);
    const tip = yield* readGit(env, ['rev-parse', '--verify', '--quiet', ref], { codes: [1] });
    if (!tip) return;
    if (base === undefined && tip !== head)
      return yield* Effect.logWarning(`1 skipped cleanup ${branch}: no exact merged head`);
    const isLanded = (sha: string) =>
      Effect.gen(function* () {
        if (head && (yield* Effect.isSuccess(hostGit(env, ['merge-base', '--is-ancestor', sha, head])))) return true;
        return (
          base !== undefined && (yield* Effect.isSuccess(hostGit(env, ['merge-base', '--is-ancestor', sha, base])))
        );
      });
    if (!(yield* isLanded(tip))) return yield* Effect.logWarning(`1 skipped checkout cleanup ${branch}: unlanded`);
    const trees = (yield* readGit(env, ['worktree', 'list', '--porcelain', '-z']))
      .split('\0\0')
      .filter(t => t.split('\0').includes(`branch ${ref}`))
      .map(t => {
        const fields = t.split('\0');
        return { path: fields[0]!.slice('worktree '.length), sha: fields.find(f => f.startsWith('HEAD '))!.slice(5) };
      });
    const outside = yield* Effect.try(() => {
      if (!trees.length) return [];
      const root = realpathSync(getCheckoutPaths(data, '').dir);
      return trees.filter(({ path }) => {
        const at = relative(root, existsSync(path) ? realpathSync(path) : resolve(path));
        return !at || at === '..' || at.startsWith(`..${sep}`) || isAbsolute(at);
      });
    }).pipe(Effect.catch(e => Effect.as(Effect.logWarning(`1 skipped cleanup ${branch}: checkout root`, e), trees)));
    if (outside.length) {
      yield* Effect.forEach(outside, ({ path }) =>
        Effect.logWarning(`1 skipped cleanup ${path} ${branch}: outside engine checkout root`)
      );
      return;
    }
    for (const { path, sha } of trees) {
      const inspect = () =>
        Effect.try(() => {
          if (!existsSync(path)) return '';
          const file = join(path, '.git');
          if (realpathSync(path) !== path) throw new Error('unsafe checkout path');
          const admin = readWorktreeAdmin(git, path);
          if (
            realpathSync(admin) !== admin ||
            existsSync(join(admin, 'config.worktree')) ||
            resolve(admin, readFileSync(join(admin, 'commondir'), 'utf8').trim()) !== realpathSync(git) ||
            !lstatSync(join(admin, 'gitdir')).isFile() ||
            resolve(admin, readFileSync(join(admin, 'gitdir'), 'utf8').trim()) !== file
          )
            throw new Error('redirected checkout metadata');
          return admin;
        }).pipe(
          Effect.catch(e => Effect.as(Effect.logWarning(`1 skipped cleanup ${path} ${branch}: metadata`, e), undefined))
        );
      const admin = yield* inspect();
      if (admin === undefined) return;
      if (!admin) {
        yield* Effect.logWarning(`1 skipped checkout ${path}: missing`);
        continue;
      }
      const trusted = {
        GIT_DIR: admin,
        GIT_COMMON_DIR: resolve(git),
        GIT_WORK_TREE: path,
        GIT_INDEX_FILE: join(admin, 'index'),
      };
      const files = (yield* readGit(trusted, ['ls-files', '--stage', '-v', '-z'])).split('\0');
      if (files.some(f => /^[a-zS]/.test(f)))
        return yield* Effect.logWarning(`1 skipped checkout ${path}: hidden index flags`);
      if (files.some(f => f.slice(2).startsWith('160000 ')))
        return yield* Effect.logWarning(`1 skipped checkout ${path}: submodules`);
      const args = (yield* readGit(
        trusted,
        ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process|required)$'],
        { codes: [1] }
      ))
        .split('\0')
        .filter(Boolean)
        .flatMap(key => ['-c', `${key}=${key.endsWith('.required') ? 'false' : ''}`]);
      args.push('-c', 'extensions.worktreeConfig=false');
      const dirty = (yield* readGit(trusted, [...args, 'status', '--porcelain', '-uall', '-z', '--no-renames']))
        .split('\0')
        .filter(Boolean);
      const links = yield* Effect.try(() =>
        dirty.filter(
          f =>
            f.startsWith('?? ') &&
            basename(f.slice(3)) === 'node_modules' &&
            lstatSync(join(path, f.slice(3))).isSymbolicLink()
        )
      ).pipe(Effect.orElseSucceed(() => []));
      if (dirty.length !== links.length || !(yield* isLanded(sha)))
        return yield* Effect.logWarning(`1 skipped cleanup ${path} ${branch}: dirty or unlanded`);
      if ((yield* inspect()) !== admin) return yield* Effect.logWarning(`1 skipped removal ${path}: metadata changed`);
      const removed = yield* Effect.try(() => {
        for (const link of links) {
          const file = join(path, link.slice(3));
          if (!lstatSync(file).isSymbolicLink()) throw new Error('dependency symlink changed');
          unlinkSync(file);
        }
      }).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const now = yield* readGit(trusted, ['rev-parse', '--verify', 'HEAD']);
            const named = yield* readGit(trusted, ['symbolic-ref', '--quiet', 'HEAD'], { codes: [1] });
            if (now !== sha || named !== ref)
              return yield* Effect.as(Effect.logWarning(`1 skipped removal ${path}: HEAD changed`), false);
            yield* hostGit(trusted, [...args, 'worktree', 'remove', path]);
            return true;
          })
        ),
        Effect.catch(e => Effect.as(Effect.logWarning(`1 skipped removal ${path} ${branch}`, e), false))
      );
      if (!removed) return;
      yield* Effect.logInfo(`removed checkout ${path} branch ${branch}`);
    }
    yield* hostGit(env, ['worktree', 'prune']);
    yield* hostGit(env, ['update-ref', '--no-deref', '-d', ref, tip]);
    yield* Effect.logInfo(`removed local branch ${branch}`);
  });

const mirrorLocks = new Map<string, Semaphore.Semaphore>();
const lockMirror = (mirror: string) =>
  mirrorLocks.get(mirror) ?? mirrorLocks.set(mirror, Semaphore.makeUnsafe(1)).get(mirror)!;

const branchLocks = new Map<string, Semaphore.Semaphore>();
export const getBranchLock = (mirror: string, branch: string) => {
  const key = `${mirror}\0${branch}`;
  return branchLocks.get(key) ?? branchLocks.set(key, Semaphore.makeUnsafe(1)).get(key)!;
};

type Pulled = Pick<Issue, 'state' | 'pull'>;

const isLive = (r: Run) => !isRunDone(r) || !!r.pendingChecks;

export const removeIdleMirrorBranches = <E, F, R>(o: {
  mirror: string;
  branches: Readonly<Record<string, string>>;
  fetched: readonly Pulled[];
  readBranches: Effect.Effect<readonly string[], SandboxError>;
  removeBranch: (input: Rpc.Payload<typeof requests.removeBranch>) => Effect.Effect<void, SandboxError>;
  listRuns: Effect.Effect<readonly Run[], E, R>;
  findPulls: (branch: string) => Effect.Effect<readonly Pulled[], F, R>;
}) =>
  Effect.gen(function* () {
    const kept = yield* o.listRuns;
    const names = yield* o.readBranches.pipe(Effect.catch(e => Effect.as(Effect.logWarning('local branches', e), [])));
    const uses = (branch: string) => (r: Run) => {
      if (r.checkout) return r.checkout.branch === branch;
      const template = o.branches[r.workflow];
      return !!template && isTemplateBranch(template, branch, readIssueNumber(r.subject));
    };
    for (const branch of names.filter(isAgentBranch)) {
      const using = kept.filter(uses(branch));
      if (!using.length || using.some(isLive)) continue;
      const isLanded = (t: Pulled) => t.state === 'merged' && t.pull?.branch === branch;
      const pull = (
        o.fetched.find(isLanded) ??
        (yield* o
          .findPulls(branch)
          .pipe(Effect.catch(e => Effect.as(Effect.logWarning(`1 skipped PR lookup ${branch}`, e), [])))).find(isLanded)
      )?.pull;
      const base = using.some(r => !r.checkout)
        ? undefined
        : (pull?.base ?? using.reduce((a, b) => (a.started > b.started ? a : b)).checkout!.base);
      yield* getBranchLock(o.mirror, branch).withPermits(1)(
        Effect.gen(function* () {
          if ((yield* o.listRuns).filter(uses(branch)).some(isLive)) return;
          yield* o
            .removeBranch({ branch, base, head: pull?.head })
            .pipe(Effect.catch(e => Effect.logWarning(`checkout cleanup ${branch}`, e)));
        })
      );
    }
  });

const configured = new Set<string>();

const removeOpened = (data: string, { dir, mirror }: typeof Opened.Type) =>
  Effect.promise(async () => {
    const id = basename(dir);
    await Promise.all(
      [...Object.values(getCheckoutPaths(data, id)), ...(mirror ? [join(mirror, 'worktrees', id)] : [])].map(p =>
        rm(p, { recursive: true, force: true }).catch(e => {
          if ((e as NodeJS.ErrnoException).code !== 'ENOTDIR') throw e;
        })
      )
    );
    await rm(getOpenedPath(data, id), { force: true });
  });

const saveRun = (work: Pick<Checkout, 'git'>, keep: string, saved: string, parents: string[], message: string) =>
  Effect.gen(function* () {
    const at = yield* readGit(work.git, ['rev-parse', '--verify', '-q', keep]).pipe(Effect.orElseSucceed(() => ''));
    if (
      at &&
      at !== saved &&
      (yield* readGit(work.git, ['rev-list', '--parents', '-n1', at])) === [at, ...parents].join(' ')
    )
      return;
    yield* commitCheckout(work, keep, saved, parents, message);
  });

const closeCheckout = (data: string, dir: string) =>
  Effect.gen(function* () {
    const id = basename(dir);
    const path = getOpenedPath(data, id);
    const read = Effect.try({
      try: () => readOpened(data, id),
      catch: e => makeInfraError(`${path}: ${String(e)}`),
    }).pipe(
      Effect.filterOrFail(
        (opened): opened is typeof Opened.Type => opened?.dir === dir,
        () => makeInfraError(`${dir} is not an open checkout`)
      )
    );
    yield* read;
    yield* takeLock(`${path}.lock`);
    const opened = yield* read;
    const { mirror, keep, saved = '', rev } = opened;
    if (mirror && keep) {
      const paths = getCheckoutPaths(data, id);
      const work = { dir, git: getCheckoutGit(mirror, paths) };
      yield* Effect.flatMap(readPublishedCommit(work), baseline =>
        saveRun(
          work,
          keep,
          saved,
          [rev, saved, baseline].filter((p): p is string => !!p),
          keep + (baseline && `\n\nbaseline ${baseline}`)
        )
      ).pipe(
        Effect.tapError(() => Effect.promise(() => rename(`${dir}.owner`, `${dir}.failed`))),
        Effect.mapError(
          e => new Error(`${e.detail}; unsaved checkout preserved at ${dir}, index ${paths.index}`, { cause: e })
        ),
        Effect.orDie
      );
      writeOpened(data, { dir, mirror });
    }
    yield* removeOpened(data, opened);
  }).pipe(Effect.scoped);

export const removeDeadCheckouts = (data: string) =>
  Effect.gen(function* () {
    const dead = findDeadCheckouts(data);
    if (dead.length > 0) mkdirSync(getCachePath(data, 'index'), { recursive: true });
    let kept = 0;
    for (const id of dead) {
      const paths = getCheckoutPaths(data, id);
      yield* Effect.try({ try: () => readOpened(data, id), catch: e => makeInfraError(String(e)) }).pipe(
        Effect.flatMap(opened => {
          const mirror = opened?.mirror ?? join(data, 'mirror.git');
          return lockMirror(mirror).withPermits(1)(
            commitCheckoutOnce(getCheckoutGit(mirror, paths), `refs/agentgraph/reaped/${id}`, []).pipe(
              Effect.andThen(removeOpened(data, opened ?? { dir: paths.dir }))
            )
          );
        }),
        Effect.catch(e =>
          existsSync(paths.dir)
            ? Effect.andThen(
                Effect.logWarning(`kept unsaved checkout ${paths.dir}: ${e.detail}`),
                Effect.sync(() => void kept++)
              )
            : Effect.void
        )
      );
    }
    return kept;
  });

const recovered = new Set<string>();

export const makeGitCalls = (o: {
  data: string;
  origin: string;
  mirror?: string | undefined;
  push?: string | undefined;
  auth?: Effect.Effect<unknown, SandboxError>;
}) => {
  const mirror = o.mirror ?? join(o.data, 'mirror.git');
  const lock = lockMirror(mirror);
  const toRef = (name?: string) => (o.mirror && name === 'origin/HEAD' ? 'HEAD' : name);
  const inMirror = (args: string[], env: Record<string, string> = {}) => readGit({ GIT_DIR: mirror, ...env }, args);

  const fetch = lock.withPermits(1)(
    Effect.gen(function* () {
      if (o.mirror) {
        if (configured.has(mirror)) return;
        for (const [key, value] of Object.entries({
          'remote.origin.url': mirror,
          'remote.origin.pushurl': mirror,
          'receive.autogc': 'false',
          'receive.denyCurrentBranch': 'ignore',
          'gc.auto': '0',
        }))
          if ((yield* inMirror(['config', '--get-all', key]).pipe(Effect.orElseSucceed(() => ''))) !== value)
            yield* inMirror(['config', '--replace-all', key, value]);
        configured.add(mirror);
        return;
      }
      const token = o.auth ? yield* o.auth : undefined;
      const env = token ? yield* readFetchEnv(token) : {};
      if (!existsSync(join(mirror, 'HEAD'))) {
        yield* Effect.promise(() => mkdir(dirname(mirror), { recursive: true }));
        const part = `${mirror}.${randomBytes(4).toString('hex')}`;
        yield* Effect.gen(function* () {
          yield* hostGit({}, ['init', '--bare', '-q', part]);
          yield* hostGit({ GIT_DIR: part }, ['config', 'remote.origin.url', o.origin]);
          yield* Effect.promise(() => rename(part, mirror).catch(() => undefined));
        }).pipe(Effect.ensuring(Effect.promise(() => rm(part, { recursive: true, force: true }))));
      }
      const heads = `refs/heads/${branchPrefix}*`;
      const skipped = o.push ? [`^${heads}`] : [];
      yield* inMirror(['fetch', '--prune', '--update-head-ok', 'origin', ...fetched, ...skipped], env);
      if (o.push) yield* inMirror(['fetch', '--prune', '--no-tags', o.push, `+${heads}:${heads}`], env);
    })
  );
  const verify = (name: string) =>
    inMirror(['rev-parse', '--verify', '--quiet', `${toRef(name)}^{commit}`]).pipe(Effect.orElseSucceed(() => ''));
  const verifyBranch = (ref: string) =>
    Effect.gen(function* () {
      return (yield* verify(ref)) || (yield* verify(`refs/heads/${ref}`));
    });

  const empty = (owner: string) =>
    Effect.gen(function* () {
      const id = randomBytes(6).toString('hex');
      const { dir, input, scratch } = getCheckoutPaths(o.data, id);
      yield* Effect.tryPromise({
        try: async () => {
          writeCheckoutOwner(dir, owner);
          await Promise.all([dir, input, scratch].map(p => mkdir(p, { recursive: true })));
          writeOpened(o.data, { dir });
        },
        catch: e => makeInfraError((e as Error).message),
      }).pipe(Effect.onError(() => removeOpened(o.data, { dir })));
      return { dir, base: '', git: { GIT_DIR: join(dir, '.git'), GIT_WORK_TREE: dir }, input };
    });

  const prepare = ({
    run,
    from: ref,
    branch,
    owner,
  }: Rpc.Payload<typeof OpenCheckout>): Effect.Effect<Checkout, SandboxError> =>
    Effect.gen(function* () {
      if (ref === undefined)
        return yield* run === undefined ? empty(owner) : prepare({ from: `refs/agentgraph/runs/${run}`, owner });
      yield* fetch;
      const keep = run && `refs/agentgraph/runs/${run}`;
      const saved = keep ? yield* verify(keep) : '';
      const own = branch ? yield* verify(`refs/heads/${branch}`) : '';
      const onto = yield* verifyBranch(ref);
      const rev = own || (saved ? yield* verify(`${saved}^`) : onto);
      if (!rev) return yield* makeInfraError(`no commit for ${ref}`);
      const base = onto ? yield* inMirror(['merge-base', rev, onto]) : rev;
      const id = randomBytes(6).toString('hex');
      const paths = getCheckoutPaths(o.data, id);
      const { dir, index, input, scratch } = paths;
      const work: Checkout = {
        dir,
        base,
        ...(base !== rev && { head: rev }),
        ...(saved && { saved }),
        git: getCheckoutGit(mirror, paths),
        input,
      };
      const add = Effect.gen(function* () {
        yield* Effect.try({
          try: () => writeCheckoutOwner(dir, owner),
          catch: e => makeInfraError((e as Error).message),
        });
        yield* lock.withPermits(1)(inMirror(['worktree', 'add', '--detach', dir, rev]));
        const admin = yield* Effect.try({
          try: () => readWorktreeAdmin(mirror, dir),
          catch: e => makeInfraError((e as Error).message),
        });
        if (basename(admin) !== id) return yield* makeInfraError(`worktree admin dir ${admin} does not name ${dir}`);
        yield* Effect.tryPromise({
          try: async () => {
            await mkdir(dirname(index), { recursive: true });
            await mkdir(input, { recursive: true });
            await mkdir(scratch, { recursive: true });
            await copyFile(join(admin, 'index'), index);
          },
          catch: e => makeInfraError((e as Error).message),
        }).pipe(Effect.uninterruptible);
        if (saved) yield* hostGit(work.git, ['read-tree', '-u', '--reset', saved]);
        yield* Effect.try({
          try: () => writeOpened(o.data, { dir, mirror, ...(keep && { keep }), ...(saved && { saved }), rev }),
          catch: e => makeInfraError((e as Error).message),
        });
      });
      yield* add.pipe(Effect.onError(() => removeOpened(o.data, { dir, mirror })));
      return work;
    });

  return {
    ...workspaceCalls,
    mirror,
    open: (at: Rpc.Payload<typeof OpenCheckout>) =>
      at.branch ? getBranchLock(mirror, at.branch).withPermits(1)(prepare(at)) : prepare(at),
    readHead: ({ ref }) =>
      Effect.gen(function* () {
        yield* fetch;
        return (yield* verifyBranch(ref)) || (yield* makeInfraError(`no commit for ${ref}`));
      }),
    readBranches: () =>
      readMirrorBranches(mirror, o.mirror ? undefined : '%(if)%(worktreepath)%(then)%(refname:strip=2)%(end)'),
    removeBranch: ({ branch, base, head }) =>
      lock.withPermits(1)(removeMirrorBranch(mirror, branch, toRef(base), head, o.data)),
    writeGraph: ({ dir }) => ensureGraphRef(mirror, dir),
  } satisfies Partial<Omit<Sandbox['Service'], 'open'>> & Record<'open' | 'mirror', unknown>;
};

const runGit = <A>(effect: Effect.Effect<A, SandboxError>, { signal }: { signal: AbortSignal }) =>
  Effect.runPromiseExit(effect, { signal }).then(exit =>
    Exit.isSuccess(exit) ? exit.value : Promise.reject(Cause.squash(exit.cause))
  );

const openWorkspace = async (open: Effect.Effect<Checkout, SandboxError>, data: string, signal: AbortSignal) => {
  const work = await runGit(open, { signal });
  const close = () => Effect.runPromise(closeCheckout(data, work.dir));
  if (signal.aborted) throw await close().then(() => signal.reason);
  signal.addEventListener('abort', () => void close().catch(() => undefined), { once: true });
  return work;
};

const readMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

const readDataDir = (files: { dir: string }) => dirname(dirname(files.dir));

const openMirror = async (
  { call, files }: Pick<RequestContext<unknown>, 'call' | 'files'>,
  data = readDataDir(files)
) => {
  const { origin, mirror, push } = await call(ReadTracker, undefined).catch((e: unknown) => {
    throw makeInfraError(`tracker.read: ${readMessage(e)}`);
  });
  const auth = Effect.tryPromise({
    try: () =>
      call(ReadCheckoutToken, undefined).catch((e: unknown) => (e instanceof Refused ? undefined : Promise.reject(e))),
    catch: e => makeInfraError(`checkout.token: ${readMessage(e)}`),
  });
  return makeGitCalls({ data, origin, mirror, push, auth });
};

export default definePlugin({
  name: 'git',
  handles: [OpenCheckout, CloseCheckout, ...Object.values(requests), ...Object.values(push)],
  tools: {
    push: makeDraftTool(
      'Commit the changes in the checkout with this message and push them to the run branch.',
      Schema.Struct({ message: Schema.NonEmptyString }),
      ({ message }, run) => {
        if (!run.branch) throw new Refused({ reason: `run ${run.id} has no branch to push` });
        return { kind: 'push' as const, branch: run.branch, message };
      },
      () => true
    ),
  },
  hooks: {
    'drafts.freeze': takeRunDrafts,
    'instances.changed': async ({ instances }, { files }) => {
      for (const data of new Set([readDataDir(files), ...instances.map(i => i.data)]))
        if (!recovered.has(data) && !(await Effect.runPromise(removeDeadCheckouts(data)))) recovered.add(data);
    },
    'git.workspace.open': async (at, context) =>
      openWorkspace((await openMirror(context)).open(at), readDataDir(context.files), context.signal),
    'git.workspace.close': ({ work }, context) => runGit(closeCheckout(readDataDir(context.files), work), context),
    'git.readBranches': async (_, context) => runGit((await openMirror(context)).readBranches(), context),
    'git.readHead': async (input, context) => runGit((await openMirror(context)).readHead(input), context),
    'git.removeBranch': async (input, context) => runGit((await openMirror(context)).removeBranch(input), context),
    'git.removeIdleBranches': async ({ data, branches, fetched }, context) => {
      const instances = await context.call(engine.readInstances, undefined);
      const repo = instances.find(i => i.data === data)?.repo;
      if (repo === undefined) throw makeInfraError(`no served instance keeps its data in ${data}`);
      const calls = await openMirror(context, data);
      const ask = <A>(f: () => Promise<A>) =>
        Effect.tryPromise({
          try: f,
          catch: e => makeInfraError(readMessage(e)),
        });
      const listRuns = async () =>
        (
          await Promise.all(
            instances.filter(i => i.repo === repo).map(i => context.call(engine.listRuns, { instance: i.name }))
          )
        )
          .flat()
          .filter(isOnSubject);
      await runGit(
        removeIdleMirrorBranches({
          ...calls,
          branches,
          fetched,
          readBranches: calls.readBranches(),
          listRuns: ask(listRuns),
          findPulls: branch => ask(() => context.call(FindSubjects, { branch })),
        }),
        context
      );
    },
    'git.writeGraph': async (input, context) => runGit((await openMirror(context)).writeGraph(input), context),
    'git.saveWorkspace': (input, context) => runGit(workspaceCalls.saveWorkspace(input), context),
    'git.readSnapshot': (input, context) => runGit(workspaceCalls.readSnapshot(input), context),
    'git.restoreWorkspace': (input, context) => runGit(workspaceCalls.restoreWorkspace(input), context),
    'git.moveWorkspace': (input, context) => runGit(workspaceCalls.moveWorkspace(input), context),
    'git.readDiff': (input, context) => runGit(workspaceCalls.readDiff(input), context),
    'git.readLog': (input, context) => runGit(workspaceCalls.readLog(input), context),
    'git.readSavedWork': (input, context) => runGit(workspaceCalls.readSavedWork(input), context),
    'git.readPublished': (input, context) => runGit(pushCalls.readPublished(input), context),
    'git.writePushTree': (input, context) => runGit(pushCalls.writePushTree(input), context),
    'git.readChanges': (input, context) => runGit(pushCalls.readChanges(input), context),
    'git.writePublished': (input, context) => runGit(pushCalls.writePublished(input), context),
    'git.readCommits': (input, context) => runGit(pushCalls.readCommits(input), context),
    'git.mergeTree': (input, context) => runGit(pushCalls.mergeTree(input), context),
    'git.writeRebasedTree': (input, context) => runGit(pushCalls.writeRebasedTree(input), context),
  },
});
