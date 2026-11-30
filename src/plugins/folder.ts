import { parseJson, parseJsonlRows, readDirEntriesOrEmpty, readOrUndefined, readRecordSync } from '../read.ts';
import { makePlugin, makePluginFiles, type PluginWatch } from '../plugin.ts';
import type { RequestHost } from '../define.ts';
import {
  getStatusHeader,
  isPostedBy,
  makeBodyWithStatus,
  makePostableProposal,
  makePushResult,
  removeRunLink,
  whyUnpushable,
  writePushTree,
} from './posts.ts';
import { reviewTriggers } from './defaults.ts';
import { ensureBase, runRepoGit, runTrackerGit, isAncestor, readInstance, runGit, writeInstance } from '../instance.ts';
import type { Instance } from '../settings.ts';
import { formatInstanceFlags } from '../status.ts';
import { existsSync, type FSWatcher, watch as watchFolder } from 'node:fs';
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, dirname, join, resolve } from 'node:path';
import { Effect, Layer, Schema, Semaphore } from 'effect';
import { stringify } from 'yaml';
import { type Applied, type Comment, Event, Issue, isRunOn, readIssueNumber } from '../event.ts';
import type { Proposal } from '../proposal.ts';
import { hostGit, readGit, mergeTreeOnto, commitPublishedTree } from '../git.ts';
import { waitForLock } from '../owner.ts';
import { fileStore, Store, writeFileAtomic } from '../store.ts';
import { splitFrontmatter } from '../workflow.ts';
import { JsonValue } from '../meta.ts';
import { type Checkout, TrackerError } from '../types.ts';
import {
  type FindWrite,
  makeSubjectsLayer,
  makeTrackerError,
  readLease,
  type SetHeader,
  type SetStatus,
  type SubjectFilter,
  type WriteSubject,
} from '../subjects.ts';
import type { Rpc } from 'effect/rpc';

import {
  formatWithheldNote,
  makeIssueFilter,
  makeSubjectHandlers,
  type SubjectBinding,
  parseIssueLinks,
  parseIssueSearch,
} from './subjects.ts';
import { makeDispatch, makeHandlers } from '../dispatch.ts';
import { branchPrefix, findBranchPull, isAgentBranch, isBotLogin, Tracker, type TrackerSetup } from '../tracker.ts';

const parseIssueFile = (text: string) => {
  const { data, body } = splitFrontmatter(text);
  return { front: data as Partial<Issue>, body };
};

const formatIssueFile = (front: Partial<Issue>, body: string) => `---\n${stringify(front)}---\n\n${body}\n`;

const holding = new AsyncLocalStorage<readonly { dir: string; held: boolean }[]>();

const readRuns = (data: string) =>
  Effect.runPromise(Effect.flatMap(Store, s => s.list()).pipe(Effect.provide(fileStore(data))));

export const findPull = async (issues: readonly Issue[], data: string, n: number) => {
  const runs = await readRuns(data);
  const own = issues.find(t => t.number === n && t.pull);
  const branch = runs
    .filter(r => isRunOn(r, n) && r.checkout?.branch)
    .toSorted((a, b) => a.started.localeCompare(b.started))
    .at(-1)?.checkout?.branch;
  return findBranchPull(own ? [own] : [...issues], own?.pull?.branch ?? branch);
};

export const findBranchIssue = async (data: string, branch: string) =>
  (await readRuns(data)).filter(r => r.checkout?.branch === branch).map(r => readIssueNumber(r.subject))[0];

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

const watchTrackerEdits: PluginWatch = async context => {
  const watchers = new Map<string, FSWatcher>();
  const update = async () => {
    const live = new Map((await context.readInstances()).flatMap(i => (i.dir ? [[i.name, i.dir] as const] : [])));
    for (const [name, watcher] of watchers)
      if (!live.has(name)) {
        watcher.close();
        watchers.delete(name);
      }
    for (const [name, dir] of live)
      if (!watchers.has(name))
        watchers.set(
          name,
          watchFolder(dir, { recursive: true }, (_, file) => {
            if (file !== basename(dir) && !file?.startsWith('.tracker.lock'))
              void context.deliver({ instance: name, events: [], sweep: true });
          })
        );
  };
  await update();
  const timer = setInterval(() => void update(), 1000);
  return async () => {
    clearInterval(timer);
    for (const watcher of watchers.values()) watcher.close();
  };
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
  const folders = findFolders(readDirEntriesOrEmpty(dir));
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

const getIssuePath = (dir: string, n: number, name = 'issue.md') => join(findIssueDir(dir, n), name);

const readIssueFile = (dir: string, n: number, name: string) =>
  readFile(getIssuePath(dir, n, name), 'utf8').catch(readOrUndefined);

const readIssue = async (dir: string, n: number): Promise<Issue | undefined> => {
  const text = await readIssueFile(dir, n, 'issue.md');
  if (text === undefined) return undefined;
  const { front, body } = parseIssueFile(text);
  const [, first = '', rest = ''] = /^#*\s*(.*)\n?([\s\S]*)$/.exec(body.trim()) ?? [];
  const pull = await readIssueFile(dir, n, 'pull.json');
  return {
    number: n,
    state: 'open',
    author: '',
    ...front,
    title: front.title ?? first,
    labels: front.labels ?? [],
    body: (front.title === undefined ? rest : body).trim(),
    ...(pull !== undefined && {
      pull: parseJson(Issue.fields.pull.schema, pull, getIssuePath(dir, n, 'pull.json')),
    }),
    url: getIssuePath(dir, n),
  };
};

const readIssues = async (dir: string) =>
  (await Promise.all(findIssueNumbers(dir).map(n => readIssue(dir, n)))).filter((t): t is Issue => t !== undefined);

const writePull = (dir: string, number: number, pull?: Issue['pull']) => {
  if (pull) writeFileAtomic(getIssuePath(dir, number, 'pull.json'), pull);
};

const writeIssue = (dir: string, { number, body, url: _url, pull, ...front }: Issue) => {
  writeFileAtomic(getIssuePath(dir, number), formatIssueFile(front, body));
  writePull(dir, number, pull);
};

export const writeTimelineEvent = async (
  dir: string,
  m: Omit<Event, 'id' | 'bot' | 'at' | 'comment'> & { comment?: Pick<Comment, 'body' | 'path' | 'line' | 'under'> }
) => {
  const at = new Date().toISOString();
  const id = `${m.issue}-${randomUUID().slice(0, 8)}`;
  const comment = m.comment && { comment: { id, author: m.actor, at, ...m.comment } };
  const event = { id, ...m, bot: isBotLogin(m.actor), at, ...comment };
  await appendFile(getIssuePath(dir, m.issue, 'events.jsonl'), `${JSON.stringify(event)}\n`);
  return id;
};

const makeFolderReads = (dir: string, trust?: readonly string[]) => {
  const shown = (t: Issue): Issue =>
    t.author === me || (trust ? trust.includes(t.author) : !isBotLogin(t.author))
      ? parseIssueLinks({ ...t, body: removeRunLink(t.body) })
      : {
          ...t,
          title: formatWithheldNote(t.author, 'title'),
          body: formatWithheldNote(t.author, 'issue text'),
          withheld: true,
        };
  const readEvents = async (n: number) =>
    parseJsonlRows(getIssuePath(dir, n, 'events.jsonl'), (await readIssueFile(dir, n, 'events.jsonl')) ?? '', Event);
  const labelsPath = (n: number) => getIssuePath(dir, n, 'labels.json');
  const adopt = async (n: number) => {
    const [t, file, stored, timeline] = await Promise.all([
      readIssue(dir, n),
      stat(getIssuePath(dir, n)).catch(readOrUndefined),
      readIssueFile(dir, n, 'labels.json'),
      stat(getIssuePath(dir, n, 'events.jsonl')).catch(readOrUndefined),
    ]);
    if (!t || !file) return;
    if (stored === undefined && timeline) return writeFileAtomic(labelsPath(n), t.labels);
    const was = stored === undefined ? [] : parseJson(Schema.Array(Schema.String), stored, labelsPath(n));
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
      await appendFile(getIssuePath(dir, n, 'events.jsonl'), rows.map(m => `${JSON.stringify(m)}\n`).join(''));
    writeFileAtomic(labelsPath(n), t.labels);
  };
  const readTimeline = async (n: number) => {
    await adopt(n);
    return readEvents(n);
  };
  const readIssueEvents = async (n: number) =>
    (await readTimeline(n)).map(m => {
      const trusted = m.trusted && (!trust || trust.includes(m.actor));
      if (!m.comment) return { ...m, trusted };
      const body = trusted || m.actor === me ? removeRunLink(m.comment.body) : formatWithheldNote(m.actor);
      return { ...m, trusted, comment: { ...m.comment, body } };
    });
  const must = async (n: number) => {
    const t = await readIssue(dir, n);
    if (!t) throw new TrackerError({ status: 404, message: `no issue #${n}` });
    return t;
  };
  const io = <A>(f: () => Promise<A>) =>
    Effect.tryPromise({
      try: () => runLocked(dir, f),
      catch: makeTrackerError,
    });
  const find = ({ query, limit, ...filter }: SubjectFilter) =>
    query === undefined
      ? io(async () => (await readIssues(dir)).filter(makeIssueFilter(filter)).map(shown))
      : Effect.flatMap(parseIssueSearch(query, { ...filter, ...(limit && { limit }) }), ({ terms, state, limit }) =>
          io(async () =>
            (await readIssues(dir))
              .filter(issue => !issue.pull)
              .filter(issue => state === 'all' || issue.state === state)
              .filter(issue =>
                terms.every(term => `${issue.title}\n${issue.body}`.toLowerCase().includes(term.toLowerCase()))
              )
              .slice(0, limit)
              .map(shown)
          )
        );
  return {
    readEvents,
    labelsPath,
    adopt,
    readTimeline,
    must,
    find,
    issue: (n: number) => io(async () => ({ ...shown(await must(n)), events: await readIssueEvents(n) })),
    events: (cursor: string) =>
      io(async () =>
        (await Promise.all(findIssueNumbers(dir).map(readIssueEvents)))
          .flat()
          .filter(m => m.at > cursor)
          .toSorted((a, b) => a.at.localeCompare(b.at))
      ),
    base: readGit({ GIT_DIR: join(dir, 'origin.git') }, ['symbolic-ref', 'HEAD']).pipe(
      Effect.map(out => out.replace(/^refs\/heads\//, '')),
      Effect.mapError(e => new TrackerError({ message: e.detail }))
    ),
  };
};

const folders = new Map<
  string,
  { lock: Semaphore.Semaphore; pushed: Map<string, string>; held: Map<string, Set<string>> }
>();

const makeFolderWriter = (dir: string, as?: string, trust?: readonly string[]) => {
  const kept = folders.get(resolve(dir)) ?? { lock: Semaphore.makeUnsafe(1), pushed: new Map(), held: new Map() };
  folders.set(resolve(dir), kept);
  const { lock, pushed, held } = kept;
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
  const { readEvents, labelsPath, adopt, readTimeline, must } = makeFolderReads(dir, trust);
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
    writePull(dir, number, pull);
    return number;
  };

  const writeDiff = async (work: Checkout, k: number, base: string, head: string) =>
    writeFile(getIssuePath(dir, k, 'diff.patch'), await git(work, 'diff', `${await tip(work, base)}...${head}`));
  const moved = async (work: Checkout, branch: string, head: string) => {
    for (const pr of await readIssues(dir)) {
      if (pr.pull?.branch !== branch || pr.state !== 'open') continue;
      writeIssue(dir, { ...pr, pull: { ...pr.pull, head } });
      await writeDiff(work, pr.number, pr.pull.base, head);
    }
    return head;
  };
  const publish = async (work: Checkout, branch: string, was: string | undefined, head: string, tree: string) => {
    const lease = `--force-with-lease=refs/heads/${branch}:${was ?? ''}`;
    await git(work, 'push', '-q', lease, 'origin', `${head}:refs/heads/${branch}`);
    await Effect.runPromise(commitPublishedTree(work, tree));
    pushed.set(work.dir, head);
    return `${branch}@${await moved(work, branch, head)}`;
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
      return { proposal: p, ok: true, url: getIssuePath(dir, k), id: String(k) };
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
        return { proposal: p, ok: true, id, url: `${getIssuePath(dir, n)}#${id}` };
      }
      case 'label': {
        const added = (p.add ?? []).filter(l => !t.labels.includes(l) && !p.remove?.includes(l));
        const removed = t.labels.filter(l => p.remove?.includes(l));
        const labels = [...t.labels.filter(l => !removed.includes(l)), ...added];
        writeIssue(dir, { ...t, labels });
        for (const label of added) await say({ issue: n, kind: 'label', label });
        for (const label of removed) await say({ issue: n, kind: 'unlabel', label });
        writeFileAtomic(labelsPath(n), labels);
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
        return { proposal: p, ...makePushResult(await publish(work, p.branch, was, head, tree), left, reported) };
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
        for (const commit of (await git(work, 'rev-list', '--reverse', '--no-merges', `${p.from}..${p.head ?? was}`))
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
        const url = await publish(work, p.branch, was, head, tree);
        await git(work, 'read-tree', '-u', '--reset', tree);
        return { proposal: p, ok: true, url };
      }
      case 'pull_request': {
        const left = [...(held.get(p.branch) ?? [])];
        const body =
          p.body +
          (left.length
            ? `\n\nNot pushed: ${left.map(f => `\`${f}\``).join(', ')}. Files under .github/ need a maintainer.`
            : '');
        if (!isAgentBranch(p.branch)) return no(`a pull request goes from a ${branchPrefix} branch`);
        const pr = (await readIssues(dir)).find(t => t.pull?.branch === p.branch && t.state === 'open');
        if (pr?.pull) {
          writeIssue(dir, {
            ...pr,
            title: p.title,
            body: makeBodyWithStatus(body, getStatusHeader(pr.body)),
            pull: { ...pr.pull, base: p.base },
          });
          if (work && p.base !== pr.pull.base) await writeDiff(work, pr.number, p.base, await tip(work, p.branch));
          return { proposal: p, ok: true, url: pr.url };
        }
        const head = work ? await tip(work, p.branch).catch(() => '') : '';
        if (!head) return no(`branch ${p.branch} is not pushed`);
        const k = await open({ title: p.title, body, pull: { branch: p.branch, base: p.base, head } });
        if (work) await writeDiff(work, k, p.base, head);
        return { proposal: p, ok: true, url: getIssuePath(dir, k) };
      }
      case 'merge': {
        const pr = await must(p.number);
        if (!pr.pull || pr.state !== 'open') return no(`#${p.number} is not an open pull request`);
        if (pr.pull.head !== p.head) return no(`#${p.number} moved to ${pr.pull.head}`);
        writeIssue(dir, { ...pr, state: 'merged' });
        await say({ issue: p.number, kind: 'merged' });
        return { proposal: p, ok: true, url: pr.url };
      }
      case 'react': {
        const id = p.comment ?? `#${n}`;
        const lines = ((await readIssueFile(dir, n, 'reactions')) ?? '').split('\n');
        if (!lines.includes(`eyes ${id}`)) await appendFile(getIssuePath(dir, n, 'reactions'), `eyes ${id}\n`);
        return { proposal: p, ok: true, id };
      }
      case 'field':
        return no('the folder tracker has no project boards');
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
      catch: makeTrackerError,
    });
  const locked = <A>(f: () => Promise<A>) => lock.withPermits(1)(Effect.uninterruptible(io(() => runLocked(dir, f))));

  return {
    locked,
    must,
    handlers: {
      write: ({ proposal, link, checkout }: Rpc.Payload<typeof WriteSubject>, { subject }: SubjectBinding) =>
        Effect.map(
          locked(() => apply(Number(subject.id), makePostableProposal(proposal, link).posted, readLease(checkout))),
          a => ({ ...a, proposal })
        ),
      findWrite: ({ proposal: p }: Rpc.Payload<typeof FindWrite>, { subject, operation }: SubjectBinding) =>
        locked(async (): Promise<Applied | undefined> => {
          const n = Number(subject.id);
          if (p.kind === 'comment') {
            const c = (await readTimeline(n)).find(m => m.comment && isPostedBy(m.comment.body, operation))?.comment;
            return c && { proposal: p, ok: true, id: c.id, url: `${getIssuePath(dir, n)}#${c.id}` };
          }
          if (p.kind !== 'issue') return undefined;
          const t = (await readIssues(dir)).find(t => isPostedBy(t.body, operation));
          return t && { proposal: p, ok: true, url: t.url, id: String(t.number) };
        }),
      setStatus: ({ to, names }: Rpc.Payload<typeof SetStatus>, { subject }: SubjectBinding) =>
        locked(async () => {
          const n = Number(subject.id);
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
      setHeader: ({ header }: Rpc.Payload<typeof SetHeader>, { subject }: SubjectBinding) =>
        locked(async () => {
          const t = await must(Number(subject.id));
          const body = makeBodyWithStatus(t.body, header);
          if (body !== t.body) writeIssue(dir, { ...t, body });
        }),
    },
  };
};

/** @internal */
export const folderTracker = (dir: string): Layer.Layer<Tracker> =>
  Layer.sync(Tracker, () => {
    const { locked, must } = makeFolderWriter(dir);
    return {
      plugin: 'folder',
      readData: n =>
        locked(async () => ({ ...(await readItemData(dir, n)), folder: { labels: (await must(n)).labels } })),
      writeData: (n, owner, value) =>
        locked(async () => {
          await must(n);
          writeFileAtomic(getIssuePath(dir, n, 'data.json'), { ...(await readItemData(dir, n)), [owner]: value });
        }),
    };
  });

const apply = (dir: string, as: string, n: number, p: Proposal) =>
  Effect.runPromise(
    makeFolderWriter(dir, as)
      .handlers.write({ proposal: p }, { subject: { plugin: 'folder', id: String(n) }, operation: randomUUID() })
      .pipe(
        Effect.filterOrFail(
          applied => applied.ok,
          applied => new TrackerError({ message: applied.reason ?? `${p.kind} was refused` })
        )
      )
  );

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
  const pull = await findPull(await readIssues(i.tracker!), i.data, n);
  if (!pull) throw new Error(`#${n} has no pull request`);
  if (kind !== 'comment' && pull.state !== 'open') throw new Error(`#${n} has no open pull request`);
  await writeTrustedEvent(i.tracker, i.owner, { issue: pull.number, kind, comment });
};

/** @internal */
export const writeClosed = (dir: string, as: string, n: number) =>
  runLocked(dir, async () => {
    const t = await readIssue(dir, n);
    if (!t) throw new Error(`no issue #${n}`);
    writeIssue(dir, { ...t, state: 'closed' });
    await writeTrustedEvent(dir, as, { issue: n, kind: 'closed' });
  });

/** @internal */
export const mergePull = (i: Pick<Instance, 'tracker' | 'owner' | 'data'>, n: number) =>
  runLocked(i.tracker, async () => {
    const pr = await findPull(await readIssues(i.tracker!), i.data, n);
    if (!pr || pr.state !== 'open') throw new Error(`#${n} has no open pull request`);
    const { base, branch, head } = pr.pull;
    const at = await runTrackerGit(i, ['rev-parse', `refs/heads/${base}`]);
    if (!(await isAncestor(i, at, head)))
      throw new Error(`${base} moved since ${branch} branched; review ${n} changes "rebase" first`);
    await runTrackerGit(i, ['update-ref', `refs/heads/${base}`, head, at]);
    await apply(i.tracker, i.owner, pr.number, { kind: 'merge', number: pr.number, head });
    const open = (await readIssues(i.tracker)).filter(t => t.state === 'open');
    for (const t of open) if (t.pull?.base === branch) writePull(i.tracker, t.number, { ...t.pull, base });
    const issue = await findBranchIssue(i.data, branch);
    if (issue !== undefined && open.some(t => t.number === issue)) await writeClosed(i.tracker, i.owner, issue);
    return pr.pull;
  });

/** @internal */
export const writePullToRepo: NonNullable<TrackerSetup['export']> = async (i, n, to = {}) => {
  const pr = await findPull(await readIssues(i.tracker!), i.data, n);
  if (!pr) return undefined;
  const { branch, base, head } = pr.pull;
  const stat = await runTrackerGit(i, [
    'diff',
    '--stat',
    '--no-ext-diff',
    '--no-textconv',
    `refs/heads/${base}...${head}`,
  ]);
  if (to.patch && pr.state === 'merged') return { why: `#${pr.number} is merged into ${base}` };
  if (to.patch) {
    const patch = await runTrackerGit(i, ['format-patch', '--stdout', `refs/heads/${base}..${head}`]);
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
  const current = await runRepoGit(i.checkout, ['rev-parse', '-q', '--verify', ref], [1]);
  if (current === head) return { ref: name, base, stat };
  const exported = saved.exported[ref];
  if (current && current !== exported) return { why: `${name} in your repo moved since agentgraph wrote it` };
  if (!current && exported && to.auto)
    return {
      why: `${name} was deleted in your repo; agi export ${n}${formatInstanceFlags(i.checkout, dirname(i.dir), basename(i.dir))} writes it again`,
    };
  const checkedOut = (await runRepoGit(i.checkout, ['worktree', 'list', '--porcelain'])).split('\n');
  if (checkedOut.includes(`branch ${ref}`)) return { why: `${name} is checked out in your repo` };
  const haves: string[] = [];
  for (const at of [await runTrackerGit(i, ['rev-parse', '-q', '--verify', 'refs/agentgraph/repo'], [1]), exported])
    if (at && (await succeeds(runRepoGit(i.checkout, ['cat-file', '-e', `${at}^{commit}`])))) haves.push(at);
  const list = await runTrackerGit(i, ['rev-list', '--objects', head, '--not', ...haves]);
  const keep = list ? await sendPack(i, list) : undefined;
  try {
    await runRepoGit(i.checkout, ['rev-list', '--objects', '--quiet', head, '--not', '--all']);
    await runRepoGit(i.checkout, ['update-ref', '--no-deref', '-m', 'agentgraph export', ref, head, current]);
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
  const packs = await runRepoGit(i.checkout, ['rev-parse', '--path-format=absolute', '--git-path', 'objects/pack']);
  const pack = await Effect.runPromise(
    hostGit({ GIT_DIR: join(i.tracker, 'origin.git') }, ['pack-objects', '-q', '--stdout'], { input: list })
  );
  const [, id] =
    /^keep\t(\w+)$/m.exec(
      await runGit({}, ['-C', i.checkout, 'index-pack', '--stdin', '--strict', '--keep=agentgraph export'], [], pack)
    ) ?? [];
  if (!id) throw new Error(`git index-pack kept no pack in ${i.checkout}`);
  return join(packs, `pack-${id}.keep`);
};

export const makeFolderSetup = (dir: string | undefined): TrackerSetup => {
  if (!dir) throw new Error('the folder tracker needs a folder: --tracker <dir>');
  const at = <I extends Instance>(i: I): I => ({ ...i, tracker: dir });
  const mirror = join(dir, 'origin.git');
  return {
    layer: () => folderTracker(dir),
    writeAs: () => folderTracker(dir),
    origin: { origin: mirror, mirror },
    ensureBase: i => ensureBase(at(i)),
    readPull: async (data, issue) => {
      const pull = await findPull(await readIssues(dir), data, issue);
      return pull && { number: pull.number, diff: readRecordSync(getIssuePath(dir, pull.number, 'diff.patch')) };
    },
    writePullEvent: (i, issue, event) => writePullEvent(at(i), issue, event),
    merge: (i, issue) => mergePull(at(i), issue),
    close: async (i, issue) => {
      const open = new Set((await readIssues(dir)).filter(t => t.state === 'open').map(t => t.number));
      const pull = await findPull(await readIssues(dir), i.data, issue);
      const moved = (pull && (await findBranchIssue(i.data, pull.pull.branch))) ?? issue;
      const closed = [...new Set([issue, moved, pull?.number ?? issue])].filter(k => open.has(k));
      for (const k of closed) await writeClosed(dir, i.owner, k);
      return closed;
    },
    export: (i, issue, to) => writePullToRepo(at(i), issue, to),
  };
};

const readItemData = async (dir: string, n: number) =>
  parseJson(
    Schema.Record(Schema.String, JsonValue),
    (await readIssueFile(dir, n, 'data.json')) ?? '{}',
    getIssuePath(dir, n, 'data.json')
  );

const readFolderDir = (tracker: RequestHost['tracker']) => {
  if (!tracker?.dir) throw new TrackerError({ message: 'the folder tracker needs a folder: --tracker <dir>' });
  return tracker.dir;
};
const readFolder = (tracker: RequestHost['tracker']) => makeFolderReads(readFolderDir(tracker), tracker?.trust);
const writeFolder = (tracker: RequestHost['tracker']) =>
  makeFolderWriter(readFolderDir(tracker), tracker?.as, tracker?.trust).handlers;

export const folder = () =>
  makePlugin({
    name: 'folder',
    data: { schema: Schema.Struct({ labels: Schema.Array(Schema.String) }) },
    triggers: reviewTriggers,
    watch: watchTrackerEdits,
    handles: makeSubjectHandlers({
      read: (_, { tracker, subject }) => readFolder(tracker).issue(readIssueNumber(subject)),
      find: (filter, { tracker }) => readFolder(tracker).find(filter),
      events: ({ cursor }, { tracker }) => readFolder(tracker).events(cursor),
      base: (_, { tracker }) => readFolder(tracker).base,
      write: (payload, host) => writeFolder(host.tracker).write(payload, host),
      findWrite: (payload, host) => writeFolder(host.tracker).findWrite(payload, host),
      setStatus: (payload, host) => writeFolder(host.tracker).setStatus(payload, host),
      setHeader: (payload, host) => writeFolder(host.tracker).setHeader(payload, host),
    }),
    tracker: ({ dir }) => makeFolderSetup(dir),
  });

export const makeFolderSubjects = (dir: string, trust?: readonly string[], as?: string) => {
  const handles = folder().handles ?? {};
  const table = makeHandlers([{ name: 'folder', handles }]);
  const tracker = { plugin: 'folder', dir, ...(trust && { trust }), ...(as && { as }) };
  return makeSubjectsLayer(
    tracker,
    (subject, operation) =>
      makeDispatch(table, () => ({
        settings: undefined,
        env: {},
        files: makePluginFiles(dir, 'folder'),
        log: () => {},
        repo: dir,
        tracker,
        signal: new AbortController().signal,
      }))('engine', { caller: 'engine', subject, operation }),
    request => Object.hasOwn(handles, request._tag)
  );
};

export const makeFolderLayer = (dir: string, as?: string, trust?: readonly string[]) =>
  Layer.merge(folderTracker(dir), makeFolderSubjects(dir, trust, as));
