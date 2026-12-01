import { randomBytes } from 'node:crypto';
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
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Effect, Layer, Schema, Semaphore, Stream } from 'effect';
import { CheckoutCredential } from './subjects.ts';
import {
  branchPrefix,
  commitCheckout,
  commitCheckoutOnce,
  hostGit,
  readGit,
  readBranches,
  readWorktreeAdmin,
} from './git.ts';
import { isOwnerRunning, startHeartbeat } from './owner.ts';
import { readDirOrEmpty, readOrUndefined } from './read.ts';
import { type RunnerCheckout, Runner, Sandbox } from './sandbox.ts';
import { type RunCommandCall, readCommandLines } from './command.ts';
import { type Checkout, type SandboxCommand, type CommandExit, type TrackerError, makeInfraError } from './types.ts';

export const writeCheckoutOwner = (dir: string) => {
  mkdirSync(dirname(dir), { recursive: true });
  writeFileSync(`${dir}.owner`, startHeartbeat());
};

export const getCachePath = (data: string, ...parts: string[]) => join(data, 'cache', ...parts);

export const isCommittedGraph = (i: { data: string }, graph: string) =>
  resolve(graph).startsWith(getCachePath(i.data, 'graphs'));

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

const removeCheckout = (data: string, id: string) =>
  Promise.all(
    Object.values(getCheckoutPaths(data, id)).map(p =>
      rm(p, { recursive: true, force: true }).catch(e => {
        if ((e as NodeJS.ErrnoException).code !== 'ENOTDIR') throw e;
      })
    )
  );

const readFetchEnv = (auth: Effect.Effect<unknown, TrackerError>) =>
  Effect.flatMap(auth, Schema.decodeUnknownEffect(CheckoutCredential, { onExcessProperty: 'error' })).pipe(
    Effect.mapError(e => makeInfraError(`checkout.token: ${e.message}`)),
    Effect.map(({ url, header }) => ({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `http.${url}.extraheader`,
      GIT_CONFIG_VALUE_0: header,
    }))
  );

const fetched = ['+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*', '+HEAD:refs/remotes/origin/HEAD'];
const outputLimit = 64 << 10;

export const removeBranch = (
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

export const makeSandbox = (o: {
  data: string;
  origin: string;
  mirror?: string;
  push?: string;
  auth?: Effect.Effect<Readonly<Record<string, string>>, TrackerError>;
  run: RunCommandCall;
}): Layer.Layer<Sandbox, never, Runner> =>
  Layer.effect(
    Sandbox,
    Effect.gen(function* () {
      const runner = yield* Runner;
      const mirror = o.mirror ?? join(o.data, 'mirror.git');
      let configured = false;
      const lock = mirrorLocks.get(mirror) ?? mirrorLocks.set(mirror, Semaphore.makeUnsafe(1)).get(mirror)!;
      const opened = new Map<string, Pick<RunnerCheckout, 'tools'>>();
      const toRef = (name?: string) => (o.mirror && name === 'origin/HEAD' ? 'HEAD' : name);
      const inMirror = (args: string[], env: Record<string, string> = {}) => readGit({ GIT_DIR: mirror, ...env }, args);

      const fetch = lock.withPermits(1)(
        Effect.gen(function* () {
          if (o.mirror) {
            if (configured) return;
            for (const [key, value] of Object.entries({
              'remote.origin.url': mirror,
              'remote.origin.pushurl': mirror,
              'receive.autogc': 'false',
              'receive.denyCurrentBranch': 'ignore',
              'gc.auto': '0',
            }))
              if ((yield* inMirror(['config', '--get-all', key]).pipe(Effect.orElseSucceed(() => ''))) !== value)
                yield* inMirror(['config', '--replace-all', key, value]);
            configured = true;
            return;
          }
          const env = o.auth ? yield* readFetchEnv(o.auth) : {};
          if (!existsSync(join(mirror, 'HEAD'))) {
            yield* Effect.promise(() => mkdir(dirname(mirror), { recursive: true }));
            const part = `${mirror}.${randomBytes(4).toString('hex')}`;
            yield* Effect.asVoid(hostGit({}, ['init', '--bare', '-q', part]));
            yield* Effect.asVoid(hostGit({ GIT_DIR: part }, ['config', 'remote.origin.url', o.origin]));
            yield* Effect.promise(() => rename(part, mirror).catch(() => rm(part, { recursive: true, force: true })));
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
      const readHead = (ref: string) =>
        Effect.gen(function* () {
          yield* fetch;
          return (yield* verifyBranch(ref)) || (yield* makeInfraError(`no commit for ${ref}`));
        });

      const checkoutGit = ({ dir, index }: ReturnType<typeof getCheckoutPaths>) => ({
        GIT_DIR: mirror,
        GIT_WORK_TREE: dir,
        GIT_INDEX_FILE: index,
      });
      const dead = findDeadCheckouts(o.data);
      if (dead.length > 0) mkdirSync(getCachePath(o.data, 'index'), { recursive: true });
      for (const id of dead) {
        const paths = getCheckoutPaths(o.data, id);
        yield* commitCheckoutOnce(checkoutGit(paths), `refs/agentgraph/reaped/${id}`, []).pipe(
          Effect.andThen(Effect.promise(() => removeCheckout(o.data, id))),
          Effect.catch(e =>
            existsSync(paths.dir) ? Effect.logWarning(`kept unsaved checkout ${paths.dir}: ${e.detail}`) : Effect.void
          )
        );
      }

      const open = (work: Checkout, graph: Parameters<Sandbox['Service']['checkout']>[3]) =>
        Effect.gen(function* () {
          const { lines: _, tools, ...found } = yield* runner.open(work, graph);
          yield* Effect.acquireRelease(
            Effect.sync(() => opened.set(work.dir, { ...(tools && { tools }) })),
            () => Effect.sync(() => opened.delete(work.dir))
          );
          return Object.assign(work, found);
        });

      const empty = (graph: Parameters<Sandbox['Service']['checkout']>[3]) =>
        Effect.gen(function* () {
          const id = randomBytes(6).toString('hex');
          const { dir, input, scratch } = getCheckoutPaths(o.data, id);
          yield* Effect.acquireRelease(
            Effect.tryPromise({
              try: async () => {
                writeCheckoutOwner(dir);
                await Promise.all([dir, input, scratch].map(p => mkdir(p, { recursive: true })));
              },
              catch: e => makeInfraError((e as Error).message),
            }).pipe(Effect.onError(() => Effect.promise(() => removeCheckout(o.data, id)))),
            () => Effect.promise(() => removeCheckout(o.data, id))
          );
          return yield* open({ dir, base: '', git: { GIT_DIR: join(dir, '.git'), GIT_WORK_TREE: dir }, input }, graph);
        });

      const checkout: Sandbox['Service']['checkout'] = (ref, branch, keep, graph) =>
        Effect.gen(function* () {
          if (ref === undefined) return yield* empty(graph);
          yield* fetch;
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
            git: checkoutGit(paths),
            input,
          };
          const save = (name: string) =>
            commitCheckout(
              work,
              name,
              saved,
              [rev, saved, work.published],
              name + (work.published ? `\n\nbaseline ${work.published}` : '')
            ).pipe(
              Effect.tapError(() => Effect.promise(() => rename(`${dir}.owner`, `${dir}.failed`))),
              Effect.mapError(
                e => new Error(`${e.detail}; unsaved checkout preserved at ${dir}, index ${index}`, { cause: e })
              ),
              Effect.orDie
            );
          let admin = '';
          const add = Effect.gen(function* () {
            yield* Effect.try({ try: () => writeCheckoutOwner(dir), catch: e => makeInfraError((e as Error).message) });
            yield* lock.withPermits(1)(inMirror(['worktree', 'add', '--detach', dir, rev]));
            admin = yield* Effect.try({
              try: () => {
                const found = readWorktreeAdmin(mirror, dir);
                if (basename(found) !== basename(dir))
                  throw new Error(`worktree admin dir ${found} does not name ${dir}`);
                return found;
              },
              catch: e => makeInfraError((e as Error).message),
            });
            yield* Effect.tryPromise({
              try: async () => {
                await mkdir(dirname(index), { recursive: true });
                await mkdir(input, { recursive: true });
                await mkdir(scratch, { recursive: true });
                await copyFile(join(admin, 'index'), index);
              },
              catch: e => makeInfraError((e as Error).message),
            });
            if (saved) yield* hostGit(work.git, ['read-tree', '-u', '--reset', saved]);
          });
          const remove = Effect.promise(() =>
            Promise.all([removeCheckout(o.data, id), admin && rm(admin, { recursive: true, force: true })])
          );
          yield* Effect.acquireRelease(add.pipe(Effect.onError(() => remove)), () =>
            Effect.andThen(keep ? save(keep) : Effect.void, remove)
          );
          return yield* open(work, graph);
        });

      const find = (dir: string) =>
        Effect.suspend(() => Effect.fromNullishOr(opened.get(dir))).pipe(
          Effect.mapError(() => makeInfraError(`${dir} is not a checkout of this sandbox`))
        );

      const lines = (c: SandboxCommand) => Stream.unwrap(Effect.as(find(c.dir), readCommandLines(o.run, c)));

      return {
        readBranches: () =>
          readBranches(mirror, o.mirror ? undefined : '%(if)%(worktreepath)%(then)%(refname:strip=2)%(end)'),
        readHead,
        removeBranch: (branch, base, head) =>
          lock.withPermits(1)(removeBranch(mirror, branch, toRef(base), head, o.data)),
        checkout,
        lines,
        tools: dir =>
          Effect.flatMap(find(dir), box => box.tools?.(dir) ?? makeInfraError('this runner cannot serve host tools')),
        exec: c =>
          Effect.scoped(
            Stream.runFold(
              lines(c),
              (): CommandExit => ({ code: 0, output: '' }),
              (exit, piece) =>
                typeof piece === 'string'
                  ? { ...exit, output: (exit.output + piece + '\n').slice(-outputLimit) }
                  : { ...exit, ...piece }
            )
          ),
      };
    })
  );
