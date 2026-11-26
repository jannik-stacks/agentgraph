import { parseJson, readDirEntriesOrEmpty, readOrUndefined } from '../read.ts';
import { makePlugin } from '../plugin.ts';
import {
  ensureBase,
  findBranchIssue,
  findPull,
  findPullIssue,
  readInstance,
  runGit,
  writeInstance,
} from '../instance.ts';
import type { Instance } from '../settings.ts';
import { formatInstanceFlags } from '../status.ts';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, rm, stat, watch, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, dirname, join, resolve } from 'node:path';
import { Effect, Layer, Schema, Stream, Semaphore } from 'effect';
import { stringify } from 'yaml';
import {
  makeBodyWithStatus,
  getStatusHeader,
  removeRunLink,
  type Applied,
  type Comment,
  Event,
  Issue,
} from '../event.ts';
import type { Proposal } from '../proposal.ts';
import { hostGit, readGit, mergeTreeOnto, commitPublishedTree } from '../git.ts';
import { waitForLock } from '../owner.ts';
import { parseJsonlRows, readRecordSync, writeFileAtomic } from '../store.ts';
import { splitFrontmatter } from '../workflow.ts';
import { type Checkout, TrackerError } from '../types.ts';
import {
  branchPrefix,
  formatWithheldNote,
  isAgentBranch,
  isBotLogin,
  isPostedBy,
  makeCommentWithAgentRequest,
  makeIssueFilter,
  makePostableProposal,
  makePushResult,
  parseIssueLinks,
  parseIssueSearch,
  Tracker,
  type TrackerSetup,
  whyUnpushable,
  writeProposal,
  writePushTree,
} from '../tracker.ts';

const parseIssueFile = (text: string) => {
  const { data, body } = splitFrontmatter(text);
  return { front: data as Partial<Issue>, body };
};

const formatIssueFile = (front: Partial<Issue>, body: string) => `---\n${stringify(front)}---\n\n${body}\n`;

const holding = new AsyncLocalStorage<readonly { dir: string; held: boolean }[]>();

/** @internal */
export const runLocked = async <A>(dir: string, f: () => Promise<A>): Promise<A> => {
  const tokens = holding.getStore() ?? [];
  if (tokens.some(t => t.held && t.dir === resolve(dir))) return f();
  const release = await waitForLock('.tracker', dir);
  const token = { dir: resolve(dir), held: true };
  try {
    return await holding.run([...tokens, token], f);
  } finally {
    token.held = false;
    await release();
  }
};

/** @internal */
export const waitForTrackerEdit = async (dir: string, signal: AbortSignal) => {
  for await (const { filename } of watch(dir, { signal, recursive: true }))
    if (filename !== basename(dir) && !filename?.startsWith('.tracker.lock')) return;
};

type IssueFrontmatter = Pick<Issue, 'title' | 'author' | 'labels'> &
  Partial<Omit<Issue, 'number' | 'body' | 'url' | 'pull'>>;

const isIssueFolder = (name: string) => /^\d+$/.test(name);

const isStatusFolder = (name: string) =>
  !isIssueFolder(name) && !/[/\\]/.test(name) && !['', '.', '..', 'origin.git'].includes(name) && !name.startsWith('.');

const findFolders = (entries: ReturnType<typeof readDirEntriesOrEmpty>) =>
  entries.flatMap(f => (f.isDirectory() ? [f.name] : []));

const readStatusFolders = (dir: string) => findFolders(readDirEntriesOrEmpty(dir)).filter(isStatusFolder);

/** @internal */
export const findIssueNumbers = (dir: string) => {
  const entries = readDirEntriesOrEmpty(dir);
  const old = entries.find(f => /^\d+\.(md|jsonl)$/.test(f.name))?.name;
  if (old)
    throw new Error(`${dir} holds ${old} in the old flat layout; move each issue into its folder <n>/ (see runs.md)`);
  const folders = findFolders(entries);
  return [
    ...new Set(
      [...folders, ...folders.filter(isStatusFolder).flatMap(s => findFolders(readDirEntriesOrEmpty(join(dir, s))))]
        .filter(isIssueFolder)
        .map(Number)
    ),
  ].toSorted((a, b) => a - b);
};

/** @internal */
export const findIssueDir = (dir: string, n: number) => {
  const top = join(dir, String(n));
  if (existsSync(top)) return top;
  return (
    readStatusFolders(dir)
      .map(s => join(dir, s, String(n)))
      .find(existsSync) ?? top
  );
};

const fileIssue = async (dir: string, front: IssueFrontmatter, body: string, first = 1): Promise<number> => {
  const draft = join(dir, `.new-${randomUUID()}`);
  await mkdir(draft, { recursive: true });
  await writeFile(join(draft, 'issue.md'), formatIssueFile({ state: 'open', ...front }, body));
  for (;;) {
    const number = Math.max(first - 1, ...findIssueNumbers(dir)) + 1;
    const made = await rename(draft, join(dir, String(number))).then(
      () => true,
      (e: NodeJS.ErrnoException) => (['EEXIST', 'ENOTEMPTY'].includes(e.code ?? '') ? false : Promise.reject(e))
    );
    if (made) return number;
  }
};

export const writeIssueFile = (dir: string, front: IssueFrontmatter, body: string, first?: number) =>
  runLocked(dir, () => fileIssue(dir, front, body, first));

const me = 'agentgraph[bot]';

const timelinePath = (dir: string, n: number) => join(findIssueDir(dir, n), 'events.jsonl');

/** @internal */
export const writeTimelineEvent = async (
  dir: string,
  m: Omit<Event, 'id' | 'bot' | 'at' | 'comment'> & { comment?: Pick<Comment, 'body' | 'path' | 'line' | 'under'> }
) => {
  const at = new Date().toISOString();
  const id = `${m.issue}-${randomUUID().slice(0, 8)}`;
  const comment = m.comment && { comment: { id, author: m.actor, at, ...m.comment } };
  const event = { id, ...m, bot: isBotLogin(m.actor), at, ...comment };
  await appendFile(timelinePath(dir, m.issue), `${JSON.stringify(event)}\n`);
  return id;
};

/** @internal */
export const folderTracker = (dir: string, as?: string, trust?: readonly string[]): Layer.Layer<Tracker> =>
  Layer.effect(
    Tracker,
    Effect.map(Semaphore.make(1), lock => {
      const md = (n: number) => join(findIssueDir(dir, n), 'issue.md');
      const readIssueFile = (n: number, name: string) =>
        readFile(join(findIssueDir(dir, n), name), 'utf8').catch(readOrUndefined);
      const who = as ?? me;
      const git = (work: Checkout, ...args: string[]) =>
        Effect.runPromise(
          Effect.mapError(
            readGit(work.git, [
              '-c',
              `user.name=${who}`,
              '-c',
              'user.email=agentgraph@localhost',
              '-c',
              'remote.origin.mirror=false',
              ...args,
            ]),
            e => new TrackerError({ message: e.detail })
          )
        );
      const findPushProblem = async (work: Checkout, from: string, to: string) => {
        const fields = (await git(work, 'diff-tree', '-r', '-z', '--no-renames', from, to)).split('\0');
        for (let i = 0; i + 1 < fields.length; i += 2) {
          const [oldMode, newMode] = fields[i]!.slice(1).split(' ');
          const problem = whyUnpushable(fields[i + 1]!, [oldMode!, newMode!]);
          if (problem) return problem;
        }
        return undefined;
      };
      const pushed = new Map<string, string>();
      const held = new Map<string, Set<string>>();

      const read = async (n: number): Promise<Issue | undefined> => {
        const text = await readIssueFile(n, 'issue.md');
        if (text === undefined) return undefined;
        const { front, body } = parseIssueFile(text);
        const [, first = '', rest = ''] = /^#*\s*(.*)\n?([\s\S]*)$/.exec(body.trim()) ?? [];
        const pull = await readIssueFile(n, 'pull.json');
        return {
          number: n,
          state: 'open',
          author: '',
          ...front,
          title: front.title ?? first,
          labels: front.labels ?? [],
          body: (front.title === undefined ? rest : body).trim(),
          ...(pull !== undefined && {
            pull: parseJson(Issue.fields.pull.schema, pull, join(findIssueDir(dir, n), 'pull.json')),
          }),
          url: md(n),
        };
      };
      const shown = (t: Issue): Issue =>
        t.author === me || (trust ? trust.includes(t.author) : !isBotLogin(t.author))
          ? parseIssueLinks({ ...t, body: removeRunLink(t.body) })
          : {
              ...t,
              title: formatWithheldNote(t.author, 'title'),
              body: formatWithheldNote(t.author, 'issue text'),
              withheld: true,
            };
      const writePull = async (number: number, pull?: Issue['pull']) => {
        if (pull) writeFileAtomic(join(findIssueDir(dir, number), 'pull.json'), pull);
      };
      const write = async ({ number, body, url: _url, pull, ...front }: Issue) => {
        writeFileAtomic(md(number), formatIssueFile(front, body));
        await writePull(number, pull);
      };
      const readEvents = async (n: number) =>
        parseJsonlRows(timelinePath(dir, n), (await readIssueFile(n, 'events.jsonl')) ?? '', Event);
      const seenPath = (n: number) => join(findIssueDir(dir, n), 'labels.json');
      const adopt = async (n: number) => {
        const [t, file, stored, timeline] = await Promise.all([
          read(n),
          stat(md(n)).catch(readOrUndefined),
          readIssueFile(n, 'labels.json'),
          stat(timelinePath(dir, n)).catch(readOrUndefined),
        ]);
        if (!t || !file) return;
        if (stored === undefined && timeline) return writeFileAtomic(seenPath(n), t.labels);
        const was = stored === undefined ? [] : parseJson(Schema.Array(Schema.String), stored, seenPath(n));
        const changed = [
          ...was.filter(l => !t.labels.includes(l)).map(label => ({ kind: 'unlabel' as const, label })),
          ...t.labels.filter(l => !was.includes(l)).map(label => ({ kind: 'label' as const, label })),
        ];
        if (changed.length === 0) return;
        const bot = isBotLogin(t.author);
        const rows = changed.map(c => {
          const id = `${n}-${randomUUID().slice(0, 8)}`;
          return { id, issue: n, ...c, actor: t.author, bot, trusted: !bot, at: file.mtime.toISOString() };
        });
        if (t.author && t.author !== me)
          await appendFile(timelinePath(dir, n), rows.map(m => `${JSON.stringify(m)}\n`).join(''));
        writeFileAtomic(seenPath(n), t.labels);
      };
      const readTimeline = async (n: number) => {
        await adopt(n);
        return readEvents(n);
      };
      const readIssueEvents = async (n: number) =>
        (await readTimeline(n))
          .map(m =>
            m.comment
              ? { ...m, comment: makeCommentWithAgentRequest({ ...m.comment, body: removeRunLink(m.comment.body) }) }
              : m
          )
          .map(m => (trust && !trust.includes(m.actor) ? { ...m, trusted: false } : m))
          .map(m => {
            if (!m.comment || m.trusted || m.actor === me) return m;
            const { agentRequest: _agentRequest, ...comment } = m.comment;
            return { ...m, comment: { ...comment, body: formatWithheldNote(m.actor) } };
          });
      const say = (m: Omit<Parameters<typeof writeTimelineEvent>[1], 'actor' | 'trusted'>) =>
        writeTimelineEvent(dir, { ...m, actor: who, trusted: who !== me });
      const tip = async (work: Checkout, branch: string) => {
        const ref = `refs/heads/${branch}`;
        const line = (await git(work, 'ls-remote', 'origin', ref)).split('\n').find(l => l.endsWith(`\t${ref}`));
        if (!line) throw new TrackerError({ message: `no branch ${branch}` });
        const head = line.split('\t')[0]!;
        await git(work, 'cat-file', '-e', `${head}^{commit}`).catch(() =>
          git(work, 'fetch', '-q', '--no-write-fetch-head', 'origin', head)
        );
        return head;
      };
      const open = async ({ body, pull, ...front }: Pick<Issue, 'title' | 'body'> & Partial<Issue>) => {
        const number = await fileIssue(dir, { labels: [], author: who, ...front }, body);
        await writePull(number, pull);
        return number;
      };
      const must = async (n: number) => {
        const t = await read(n);
        if (!t) throw new TrackerError({ status: 404, message: `no issue #${n}` });
        return t;
      };

      const writeDiff = async (work: Checkout, k: number, base: string, head: string) =>
        writeFile(
          join(findIssueDir(dir, k), 'diff.patch'),
          await git(work, 'diff', `${await tip(work, base)}...${head}`)
        );
      const moved = async (work: Checkout, branch: string, head: string) => {
        for (const k of findIssueNumbers(dir)) {
          const pr = await read(k);
          if (pr?.pull?.branch !== branch || pr.state !== 'open') continue;
          await write({ ...pr, pull: { ...pr.pull, head } });
          await writeDiff(work, k, pr.pull.base, head);
        }
        return head;
      };

      const apply = async (n: number, p: Proposal, work?: Checkout): Promise<Applied> => {
        const no = (reason: string, away?: true): Applied => ({
          proposal: p,
          ok: false,
          reason,
          ...(away && { moved: away }),
        });
        if (p.kind === 'issue') {
          const k = await open({
            title: p.title,
            body: p.body,
            ...(p.parent !== undefined && { parent: p.parent }),
            ...(p.milestone !== undefined && { milestone: p.milestone }),
            labels: p.labels ?? [],
          });
          return { proposal: p, ok: true, url: md(k), id: String(k) };
        }
        const t = await must(n);
        await adopt(n);
        switch (p.kind) {
          case 'comment': {
            const all = await readEvents(n);
            const parent = p.under === undefined ? undefined : all.find(m => m.comment?.id === p.under)?.comment;
            if (p.under !== undefined && !parent) return no(`no review comment ${p.under} on #${n}`);
            const { path, line } = parent ?? {};
            const placed = { ...(path && { path }), ...(line && { line }), ...(p.under && { under: p.under }) };
            const id = await say({ issue: n, kind: 'comment', comment: { body: p.body, ...placed } });
            return { proposal: p, ok: true, id, url: `${md(n)}#${id}` };
          }
          case 'label': {
            const added = (p.add ?? []).filter(l => !t.labels.includes(l) && !p.remove?.includes(l));
            const removed = t.labels.filter(l => p.remove?.includes(l));
            const labels = [...t.labels.filter(l => !removed.includes(l)), ...added];
            await write({ ...t, labels });
            for (const label of added) await say({ issue: n, kind: 'label', label });
            for (const label of removed) await say({ issue: n, kind: 'unlabel', label });
            writeFileAtomic(seenPath(n), labels);
            return { proposal: p, ok: true };
          }
          case 'push': {
            if (!isAgentBranch(p.branch)) return no(`a push goes to a ${branchPrefix} branch`);
            if (!work) return no('a push needs a worktree');
            const reported = held.get(p.branch) ?? new Set<string>();
            held.set(p.branch, reported);
            const last = pushed.get(work.dir);
            const was = await tip(work, p.branch).catch(() => undefined);
            const onto = last === undefined ? p.onto : undefined;
            if (onto && was !== (work.head ?? was)) return no(`${p.branch} moved to ${was}`, true);
            const parent = last ?? work.head ?? work.base;
            if (was && was !== parent) return no(`${p.branch} is at ${was}, the checkout builds on ${parent}`, true);
            const parents = onto ? (p.merge ? [parent, onto] : [onto]) : [parent];
            const from = await git(work, 'rev-parse', `${parent}^{tree}`);
            const { tree, held: left } = await Effect.runPromise(
              Effect.mapError(writePushTree(work, from), e => new TrackerError({ message: e.detail }))
            );
            if (left.length && tree === from) return { proposal: p, ...makePushResult(undefined, left, reported) };
            const problem = await findPushProblem(work, from, tree);
            if (problem) return no(problem);
            const head =
              !onto && tree === from
                ? parent
                : await git(work, 'commit-tree', tree, ...parents.flatMap(c => ['-p', c]), '-m', p.message);
            const lease = `--force-with-lease=refs/heads/${p.branch}:${was ?? ''}`;
            await git(work, 'push', '-q', lease, 'origin', `${head}:refs/heads/${p.branch}`);
            await Effect.runPromise(commitPublishedTree(work, tree));
            pushed.set(work.dir, head);
            return {
              proposal: p,
              ...makePushResult(`${p.branch}@${await moved(work, p.branch, head)}`, left, reported),
            };
          }
          case 'rebase': {
            if (!isAgentBranch(p.branch)) return no(`a rebase goes to a ${branchPrefix} branch`);
            if (!work) return no('a rebase needs a worktree');
            const was = await tip(work, p.branch);
            if (p.head && was !== p.onto) return no(`${p.branch} moved to ${was}`, true);
            if (p.head) {
              pushed.delete(work.dir);
              work.head = p.onto;
            }
            if (await git(work, 'rev-list', '--merges', `${p.from}..${p.head ?? was}`))
              return no(`${p.branch} contains merge commits; rebase it by hand`);
            let head = p.onto;
            let tree = await git(work, 'rev-parse', `${head}^{tree}`);
            for (const commit of (
              await git(work, 'rev-list', '--reverse', '--no-merges', `${p.from}..${p.head ?? was}`)
            )
              .split('\n')
              .filter(Boolean)) {
              const { tree: next, files } = await Effect.runPromise(
                mergeTreeOnto(work, tree, `${commit}^{tree}`, `${commit}~1^{tree}`)
              );
              if (files.length > 0) {
                if (p.head) await git(work, 'read-tree', '-u', '--reset', next);
                return no(`${p.branch} conflicts with ${p.onto}`);
              }
              if (next === tree) continue;
              if (p.head) {
                tree = next;
                continue;
              }
              const problem = await findPushProblem(work, tree, next);
              if (problem) return no(problem);
              const message = await git(work, 'log', '-1', '--format=%B', commit);
              head = await git(work, 'commit-tree', next, '-p', head, '-m', message);
              tree = next;
            }
            if (p.head) {
              await git(work, 'read-tree', '-u', '--reset', tree);
              return { proposal: p, ok: true };
            }
            const lease = `--force-with-lease=refs/heads/${p.branch}:${was}`;
            await git(work, 'push', '-q', lease, 'origin', `${head}:refs/heads/${p.branch}`);
            await git(work, 'read-tree', '-u', '--reset', tree);
            await Effect.runPromise(commitPublishedTree(work, tree));
            pushed.set(work.dir, head);
            return { proposal: p, ok: true, url: `${p.branch}@${await moved(work, p.branch, head)}` };
          }
          case 'pull_request': {
            const left = [...(held.get(p.branch) ?? [])];
            const body =
              p.body +
              (left.length
                ? `\n\nNot pushed: ${left.map(f => `\`${f}\``).join(', ')}. Files under .github/ need a maintainer.`
                : '');
            if (!isAgentBranch(p.branch)) return no(`a pull request goes from a ${branchPrefix} branch`);
            for (const k of findIssueNumbers(dir)) {
              const pr = await read(k);
              if (pr?.pull?.branch !== p.branch || pr.state !== 'open') continue;
              await write({
                ...pr,
                title: p.title,
                body: makeBodyWithStatus(body, getStatusHeader(pr.body)),
                pull: { ...pr.pull, base: p.base },
              });
              if (work && p.base !== pr.pull.base) await writeDiff(work, k, p.base, await tip(work, p.branch));
              return { proposal: p, ok: true, url: pr.url };
            }
            const head = work ? await tip(work, p.branch).catch(() => '') : '';
            if (!head) return no(`branch ${p.branch} is not pushed`);
            const k = await open({ title: p.title, body, pull: { branch: p.branch, base: p.base, head } });
            if (work) await writeDiff(work, k, p.base, head);
            return { proposal: p, ok: true, url: md(k) };
          }
          case 'merge': {
            const pr = await must(p.number);
            if (!pr.pull || pr.state !== 'open') return no(`#${p.number} is not an open pull request`);
            if (pr.pull.head !== p.head) return no(`#${p.number} moved to ${pr.pull.head}`);
            await write({ ...pr, state: 'merged' });
            await say({ issue: p.number, kind: 'merged' });
            return { proposal: p, ok: true, url: pr.url };
          }
          case 'react': {
            const id = p.comment ?? `#${n}`;
            const lines = ((await readIssueFile(n, 'reactions')) ?? '').split('\n');
            if (!lines.includes(`eyes ${id}`))
              await appendFile(join(findIssueDir(dir, n), 'reactions'), `eyes ${id}\n`);
            return { proposal: p, ok: true, id };
          }
          case 'ask':
          case 'back':
          case 'run':
          case 'tell':
            return no(`${p.kind} steers the run, not the repo`);
        }
      };

      const io = <A>(f: () => Promise<A>) =>
        Effect.tryPromise({
          try: f,
          catch: e => (e instanceof TrackerError ? e : new TrackerError({ message: (e as Error).message })),
        });
      const locked = <A>(f: () => Promise<A>) =>
        lock.withPermits(1)(Effect.uninterruptible(io(() => runLocked(dir, f))));

      return {
        searchIssues: (query, options) =>
          Effect.flatMap(parseIssueSearch(query, options), ({ terms, state, limit }) =>
            locked(async () =>
              (await Promise.all(findIssueNumbers(dir).map(read)))
                .filter((issue): issue is Issue => issue !== undefined && !issue.pull)
                .filter(issue => state === 'all' || issue.state === state)
                .filter(issue =>
                  terms.every(term => `${issue.title}\n${issue.body}`.toLowerCase().includes(term.toLowerCase()))
                )
                .slice(0, limit)
                .map(shown)
            )
          ),
        base: readGit({ GIT_DIR: join(dir, 'origin.git') }, ['symbolic-ref', 'HEAD']).pipe(
          Effect.map(out => out.replace(/^refs\/heads\//, '')),
          Effect.mapError(e => new TrackerError({ message: e.detail }))
        ),
        issues: filter =>
          locked(async () => {
            const all = await Promise.all(findIssueNumbers(dir).map(read));
            return all
              .filter((t): t is Issue => t !== undefined)
              .filter(makeIssueFilter(filter))
              .map(shown);
          }),
        issue: n =>
          locked(async () => ({
            ...shown(await must(n)),
            events: (await readIssueEvents(n)).map(m =>
              m.comment && !m.trusted && m.actor !== me
                ? { ...m, comment: { ...m.comment, body: formatWithheldNote(m.actor) } }
                : m
            ),
          })),
        since: cursor =>
          Stream.fromIterableEffect(
            locked(async () =>
              (await Promise.all(findIssueNumbers(dir).map(readIssueEvents)))
                .flat()
                .filter(m => m.at > cursor)
                .sort((a, b) => a.at.localeCompare(b.at))
            )
          ),
        apply: (n, p, work) =>
          Effect.flatMap(makePostableProposal(p), ({ posted }) => locked(() => apply(n, posted, work))).pipe(
            Effect.map(a => ({ ...a, proposal: p }))
          ),
        status: (n, to, names) =>
          locked(async () => {
            const folder = names ? names[to] : to;
            if (folder !== undefined && !isStatusFolder(folder))
              throw new TrackerError({ message: `status ${to} cannot be the folder name "${folder}"` });
            const from = findIssueDir(dir, n);
            const into = folder === undefined ? join(dir, String(n)) : join(dir, folder, String(n));
            if (!existsSync(join(from, 'issue.md'))) throw new TrackerError({ status: 404, message: `no issue #${n}` });
            if (from === into) return;
            await mkdir(dirname(into), { recursive: true });
            await rename(from, into);
          }),
        writeStatusHeader: (n, header) =>
          locked(async () => {
            const t = await read(n);
            if (!t) throw new TrackerError({ status: 404, message: `no issue #${n}` });
            const body = makeBodyWithStatus(t.body, header);
            if (body !== t.body) await write({ ...t, body });
          }),
        findPost: (n, p, operation) =>
          locked(async (): Promise<Applied | undefined> => {
            if (p.kind === 'comment') {
              const c = (await readTimeline(n)).find(m => m.comment && isPostedBy(m.comment.body, operation))?.comment;
              return c && { proposal: p, ok: true, id: c.id, url: `${md(n)}#${c.id}` };
            }
            if (p.kind !== 'issue') return undefined;
            for (const k of findIssueNumbers(dir))
              if (isPostedBy((await read(k))?.body ?? '', operation))
                return { proposal: p, ok: true, url: md(k), id: String(k) };
            return undefined;
          }),
      };
    })
  );

const origin = (i: Pick<Instance, 'tracker'>) => join(i.tracker, 'origin.git');
const inRepo = (repo: string, args: string[], codes?: number[]) => runGit({}, ['-C', repo, ...args], codes);
const inTracker = (i: Pick<Instance, 'tracker'>, args: string[], codes?: number[]) =>
  runGit({ GIT_DIR: origin(i) }, args, codes);
const isAncestor = async (i: Pick<Instance, 'tracker'>, a: string, b: string) =>
  (await inTracker(i, ['merge-base', a, b], [1])) === a;

const readIssues = (dir: string) =>
  Effect.runPromise(Effect.flatMap(Tracker, f => f.issues()).pipe(Effect.provide(folderTracker(dir))));

const apply = (dir: string, as: string, n: number, p: Proposal) =>
  Effect.runPromise(writeProposal(n, p).pipe(Effect.provide(folderTracker(dir, as))));

const writeTrustedEvent = (
  dir: string,
  as: string,
  m: Omit<Parameters<typeof writeTimelineEvent>[1], 'actor' | 'trusted'>
) => runLocked(dir, () => writeTimelineEvent(dir, { ...m, actor: as, trusted: true }));

export const writeComment = (dir: string, as: string, n: number, body: string) =>
  apply(dir, as, n, { kind: 'comment', body });

const writePullEvent = async (
  i: Pick<Instance, 'tracker' | 'owner' | 'data'>,
  n: number,
  { kind, comment }: Parameters<NonNullable<TrackerSetup['writePullEvent']>>[2]
) => {
  const pull = await findPull(folderTracker(i.tracker), i.data, n);
  if (!pull) throw new Error(`#${n} has no pull request`);
  if (kind !== 'comment' && pull.state !== 'open') throw new Error(`#${n} has no open pull request`);
  await writeTrustedEvent(i.tracker, i.owner, { issue: pull.number, kind, comment });
};

/** @internal */
export const writeLineComment = (
  i: Pick<Instance, 'tracker' | 'owner' | 'data'>,
  n: number,
  body: string,
  line: string
) => {
  const [, path, at] = /^(.+):(\d+)$/.exec(line) ?? [];
  if (!path) throw new Error('--line takes <path>:<line>');
  return writePullEvent(i, n, { kind: 'comment', comment: { body, path, line: Number(at) } });
};

/** @internal */
export const writeReview = (
  i: Pick<Instance, 'tracker' | 'owner' | 'data'>,
  n: number,
  verdict: 'approved' | 'changes_requested',
  text: string
) => writePullEvent(i, n, { kind: verdict, comment: { body: text } });

/** @internal */
export const writeLabels = (dir: string, as: string, n: number, add: string[]) =>
  apply(dir, as, n, { kind: 'label', add, remove: [] });

/** @internal */
export const writeClosed = (dir: string, as: string, n: number) =>
  runLocked(dir, async () => {
    const md = join(findIssueDir(dir, n), 'issue.md');
    if (!existsSync(md)) throw new Error(`no issue #${n}`);
    const { front, body } = parseIssueFile(readFileSync(md, 'utf8'));
    writeFileAtomic(md, formatIssueFile({ ...front, state: 'closed' }, body.trim()));
    await writeTrustedEvent(dir, as, { issue: n, kind: 'closed' });
  });

/** @internal */
export const mergePull = (i: Pick<Instance, 'tracker' | 'owner' | 'data'>, n: number) =>
  runLocked(i.tracker, async () => {
    const pr = await findPull(folderTracker(i.tracker), i.data, n);
    if (!pr || pr.state !== 'open') throw new Error(`#${n} has no open pull request`);
    const { base, branch, head } = pr.pull;
    const at = await inTracker(i, ['rev-parse', `refs/heads/${base}`]);
    if (!(await isAncestor(i, at, head)))
      throw new Error(`${base} moved since ${branch} branched; review ${n} changes "rebase" first`);
    await inTracker(i, ['update-ref', `refs/heads/${base}`, head, at]);
    await apply(i.tracker, i.owner, pr.number, { kind: 'merge', number: pr.number, head });
    const open = (await readIssues(i.tracker)).filter(t => t.state === 'open');
    for (const t of open)
      if (t.pull?.base === branch)
        writeFileAtomic(join(findIssueDir(i.tracker, t.number), 'pull.json'), { ...t.pull, base });
    const issue = await findBranchIssue(i.data, branch);
    if (issue !== undefined && open.some(t => t.number === issue)) await writeClosed(i.tracker, i.owner, issue);
    return pr.pull;
  });

/** @internal */
export const writePullToRepo = async (
  i: Instance,
  n: number,
  to: { as?: string; patch?: string; auto?: boolean } = {}
): Promise<{ ref: string; base: string; stat: string } | { why: string } | undefined> => {
  const pr = await findPull(folderTracker(i.tracker), i.data, n);
  if (!pr) return undefined;
  const { branch, base, head } = pr.pull;
  const stat = await inTracker(i, ['diff', '--stat', '--no-ext-diff', '--no-textconv', `refs/heads/${base}...${head}`]);
  if (to.patch && pr.state === 'merged') return { why: `#${pr.number} is merged into ${base}` };
  if (to.patch) {
    const patch = await inTracker(i, ['format-patch', '--stdout', `refs/heads/${base}..${head}`]);
    await writeFile(resolve(to.patch), `${patch}\n`, { flag: 'wx' });
    return { ref: resolve(to.patch), base, stat };
  }
  const saved = readInstance(dirname(i.dir), basename(i.dir)) ?? i;
  if (saved.readonly) return { why: `agentgraph does not write to ${i.checkout}; pass --patch <file>` };
  const name = to.as ?? branch;
  const ref = `refs/heads/${name}`;
  if (!isAgentBranch(name)) return { why: `${name} is not an ${branchPrefix} branch` };
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head) || !(await succeeds(runGit({}, ['check-ref-format', ref]))))
    return { why: `${name} is not a branch` };
  const current = await inRepo(i.checkout, ['rev-parse', '-q', '--verify', ref], [1]);
  if (current === head) return { ref: name, base, stat };
  const exported = saved.exported[ref];
  if (current && current !== exported) return { why: `${name} in your repo moved since agentgraph wrote it` };
  if (!current && exported && to.auto)
    return {
      why: `${name} was deleted in your repo; agi export ${n}${formatInstanceFlags(i.checkout, dirname(i.dir), basename(i.dir))} writes it again`,
    };
  const checkedOut = (await inRepo(i.checkout, ['worktree', 'list', '--porcelain'])).split('\n');
  if (checkedOut.includes(`branch ${ref}`)) return { why: `${name} is checked out in your repo` };
  const haves: string[] = [];
  for (const at of [await inTracker(i, ['rev-parse', '-q', '--verify', 'refs/agentgraph/repo'], [1]), exported])
    if (at && (await succeeds(inRepo(i.checkout, ['cat-file', '-e', `${at}^{commit}`])))) haves.push(at);
  const list = await inTracker(i, ['rev-list', '--objects', head, '--not', ...haves]);
  const keep = list ? await sendPack(i, list) : undefined;
  try {
    await inRepo(i.checkout, ['rev-list', '--objects', '--quiet', head, '--not', '--all']);
    await inRepo(i.checkout, ['update-ref', '--no-deref', '-m', 'agentgraph export', ref, head, current]);
  } finally {
    if (keep) await rm(keep, { force: true });
  }
  const now = readInstance(dirname(i.dir), basename(i.dir)) ?? i;
  i.exported = { ...now.exported, [ref]: head };
  writeInstance({ ...now, exported: i.exported });
  return { ref: name, base, stat };
};

const succeeds = (run: Promise<unknown>) =>
  run.then(
    () => true,
    () => false
  );

const sendPack = async (i: Instance, list: string) => {
  const packs = await inRepo(i.checkout, ['rev-parse', '--path-format=absolute', '--git-path', 'objects/pack']);
  const pack = await Effect.runPromise(
    hostGit({ GIT_DIR: origin(i) }, ['pack-objects', '-q', '--stdout'], { input: list })
  );
  const [, id] =
    /^keep\t(\w+)$/m.exec(
      await runGit({}, ['-C', i.checkout, 'index-pack', '--stdin', '--strict', '--keep=agentgraph export'], [], pack)
    ) ?? [];
  if (!id) throw new Error(`git index-pack kept no pack in ${i.checkout}`);
  return join(packs, `pack-${id}.keep`);
};

export const folder = makePlugin({
  name: 'folder',
  tracker: ({ dir }): TrackerSetup => {
    if (!dir) throw new Error('the folder tracker needs a folder: --tracker <dir>');
    const at = <I extends Instance>(i: I): I => ({ ...i, tracker: dir });
    const mirror = join(dir, 'origin.git');
    return {
      layer: trust => folderTracker(dir, undefined, trust),
      writeAs: (as, trust) => folderTracker(dir, as, trust),
      origin: { origin: mirror, mirror },
      waitForEdit: signal => waitForTrackerEdit(dir, signal),
      ensureBase: i => ensureBase(at(i)),
      readPull: async (data, issue) => {
        const pull = await findPull(folderTracker(dir), data, issue);
        return (
          pull && { number: pull.number, diff: readRecordSync(join(findIssueDir(dir, pull.number), 'diff.patch')) }
        );
      },
      writePullEvent: (i, issue, event) => writePullEvent(at(i), issue, event),
      merge: (i, issue) => mergePull(at(i), issue),
      close: async (i, issue) => {
        const tracker = folderTracker(dir);
        const open = new Set((await readIssues(dir)).filter(t => t.state === 'open').map(t => t.number));
        const [moved, pull] = await Promise.all([
          findPullIssue(tracker, i.data, issue),
          findPull(tracker, i.data, issue),
        ]);
        const closed = [...new Set([issue, moved, pull?.number ?? issue])].filter(k => open.has(k));
        for (const k of closed) await writeClosed(dir, i.owner, k);
        return closed;
      },
      export: (i, issue, to) => writePullToRepo(at(i), issue, to),
    };
  },
});
