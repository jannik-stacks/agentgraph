import { existsSync, watch as watchFolder } from 'node:fs';
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, dirname, join, resolve } from 'node:path';
import { Effect, Schema, Semaphore, Struct } from 'effect';
import type { Rpc } from 'effect/rpc';
import { stringify } from 'yaml';
import type { RequestHost } from '../../../src/define.ts';
import { makeDispatch, makeHandlers } from '../../../src/dispatch.ts';
import { type Applied, type Comment, Event, Issue, readIssueNumber, type Subject } from '../../../src/event.ts';
import { branchPrefix, hostGit, isAgentBranch, readGit } from '../../../src/git.ts';
import git from '../../../src/plugins/git.ts';
import * as push from '../../../src/plugins/git/push.ts';
import { isAncestor, readInstance, runGit, runRepoGit, runTrackerGit, writeInstance } from '../../../src/instance.ts';
import { JsonValue } from '../../../src/meta.ts';
import { waitForLock } from '../../../src/owner.ts';
import { definePlugin, engine, makePlugin, makePluginFiles, pickReadyEvents, pollEach, Refused } from '../../../src/plugin.ts';
import { ReadComment } from '../comments.ts';
import type { Proposal } from '../../../src/proposal.ts';
import { parseJson, parseJsonlRows, readDirEntriesOrEmpty, readFileUnder, readOrUndefined, readRecordSync, writeFileUnder } from '../../../src/read.ts';
import { formatInstanceFlags } from '../../../src/status.ts';
import { writeFileAtomic } from '../../../src/store.ts';
import { makeSubjectsLayer, makeTrackerError, type SubjectClose, type SubjectFilter, type WriteSubject, TrackerError } from '../../../src/subjects.ts';
import { type Checkout, Checkpoint } from '../../../src/types.ts';
import { splitFrontmatter } from '../../../src/workflow.ts';
import { reviewTriggers } from '../../../src/plugins/defaults.ts';
import { makeRestorer, takeStartEvents } from '../../../src/plugins/starts.ts';
import {
  type SetHeader,
  type SetStatus,
  type StatusTracker,
  writeWantedLabels,
  readIssueStatus,
  writeIssueStatus,
} from '../../../src/plugins/status.ts';
import { closedTrigger } from '../../../src/plugins/closed.ts';
import {
  removeReplaced,
  writeOutcomes,
  takeDrafts,
  makeOutcomeTools,
  readTrackerKey,
  TrackerKey,
  writePendingOutcomes,
} from '../../../src/plugins/outcomes.ts';
import {
  getStatusHeader,
  isPostedBy,
  makeBodyWithStatus,
  makePostableProposal,
  makePushResult,
  removeRunLink,
} from '../../../src/plugins/posts.ts';
import {
  findPull,
  splitApprovalNote,
  type PullExport,
  type PullMerge,
  type PullReview,
} from '../../../src/plugins/pulls.ts';
import {
  type FindWrite,
  formatWithheldNote,
  isBotLogin,
  makeIssueFilter,
  makeSubjectHandlers,
  parseIssueLinks,
  parseIssueSearch,
  type SubjectBinding,
} from '../../../src/plugins/subjects.ts';
import { verbs } from './folder-cli.ts';

const me = 'agentgraph[bot]';

const attempt = <A>(f: () => Promise<A>) => Effect.tryPromise({ try: f, catch: makeTrackerError });

const holding = new AsyncLocalStorage<readonly { dir: string; held: boolean }[]>();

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

const writeFolder = (dir: string) => (issue: number, proposal: Proposal) =>
  Effect.runPromise(
    makeFolder({ plugin: 'folder', dir }).write({ proposal }, { subject: { plugin: 'folder', id: String(issue) }, operation: randomUUID() })
  );

const watchEdits = (dir: string, changed: () => void) => {
  const watcher = watchFolder(dir, { recursive: true }, (_, file) => {
    if (file !== basename(dir) && !file?.startsWith('.tracker.lock')) changed();
  });
  return () => watcher.close();
};

const openStatus = ({ tracker }: { tracker?: RequestHost['tracker'] }): StatusTracker | undefined => {
  if (!tracker?.dir) return undefined;
  const folder = makeFolder(tracker);
  const on = (n: number) => ({ subject: { plugin: 'folder', id: String(n) }, operation: '' });
  return {
    read: folder.read,
    find: folder.find,
    setStatus: (n, payload) => folder.setStatus(payload, on(n)),
    setHeader: (n, payload) => folder.setHeader(payload, on(n)),
    write: (n, proposal, link) =>
      Effect.gen(function* () {
        const at = { ...on(n), operation: link.operation };
        if (!(yield* folder.findWrite({ proposal }, at))) return yield* folder.write({ proposal, link }, at);
        return undefined;
      }),
    ...(tracker.studio && { studio: tracker.studio }),
  };
};

const takeStarts = definePlugin({
  name: 'folder',
  keys: {
    folder: { at: ['settings', 'workflow', 'step'], schema: TrackerKey },
  },
  tools: makeOutcomeTools({ plugin: 'folder', open: openStatus }),
  hooks: {
    'drafts.freeze': ({ run, passed }, { call, files, log, claim }) =>
      takeDrafts(run, { plugin: 'folder', call, files, log, claim, open: openStatus }, passed),
    'status.changed': async (change, { call, files, log, claim, tracker }) => {
      const key = await readTrackerKey('folder', change.run, claim);
      const open = (i: { tracker?: RequestHost['tracker'] }) =>
        openStatus({
          tracker: i.tracker && {
            ...i.tracker,
            ...(tracker?.as && { as: tracker.as }),
            ...(tracker?.studio && { studio: tracker.studio }),
          },
        });
      await writeOutcomes(change.run, { plugin: 'folder', call, files, log, open });
      return writeIssueStatus(change, { plugin: 'folder', call, files, log, open, settings: key });
    },
    'instances.changed': async ({ instances }, { call, files, log }) => {
      const restores: (() => Promise<void>)[] = [];
      const open = instances.flatMap(i => {
        const tracker = i.tracker?.dir ? { ...i.tracker, dir: i.tracker.dir } : undefined;
        if (!tracker) return [];
        const dir = join(files.dir, i.name);
        const folder = makeFolder(tracker);
        const read = (n: number) => Effect.runPromise(folder.read(n));
        const write = writeFolder(tracker.dir);
        const command = async (m: Event) => {
          const c = m.comment!;
          const branch = (await read(m.issue)).pull?.branch;
          const under = c.path === undefined ? c.under : (c.under ?? c.id);
          const asked = await call(ReadComment, {
            instance: i.name,
            subject: String(m.issue),
            body: c.body,
            actor: m.actor,
            comment: c.id,
            at: m.at,
            ...(c.edited && { edited: c.edited }),
            ...(under && { under }),
            ...(branch && { branch }),
          }).catch((e: unknown): { command?: string; refused?: string } | undefined => {
            if (!(e instanceof Refused)) throw e;
            return e.busy ? undefined : {};
          });
          if (!asked) return false;
          if (asked.refused)
            await write(m.issue, { kind: 'comment', body: asked.refused }).catch((e: Error) =>
              log(`${i.name} #${m.issue} refusal: ${e.message}`)
            );
          return asked.command !== undefined || asked.refused !== undefined || undefined;
        };
        const starts = { call, log, instance: i, write, read, self: async () => me, command };
        let kept: Promise<readonly (typeof Checkpoint.Type)[]> | undefined;
        const readKept = () => (kept ??= Effect.runPromise(folder.restore));
        restores.push(makeRestorer(starts, readKept));
        const restore = makeRestorer(starts, () => Effect.runPromise(folder.restore));
        let first = true;
        const poll = async (since: string) => {
          await restore();
          await writeWantedLabels(dir, openStatus(i)!);
          try {
            const found = await Effect.runPromise(folder.events(since));
            const events = await pickReadyEvents(dir, found, { debounceMs: first ? -Infinity : 1000 });
            first = false;
            await takeStartEvents(starts, events, { dir, since });
            const seen: { events: string[]; texts?: Record<string, string> } = JSON.parse(
              (await readFileUnder(dir, 'woken.json')) ?? '{"events":[]}'
            );
            const woken = new Set(seen.events);
            const fresh = events.filter(m => m.trusted && !m.bot && !woken.has(m.id));
            const texts = Object.fromEntries(
              (await Effect.runPromise(folder.find({}))).map(t => [
                t.number,
                JSON.stringify([t.title, t.body, t.dependsOn, t.stacksOn]),
              ])
            );
            const edited = Object.keys(texts).filter(n => (seen.texts?.[n] ?? texts[n]) !== texts[n]);
            for (const n of new Set([...fresh.map(m => m.issue), ...edited.map(Number)]))
              for (const r of await call(engine.listRuns, { instance: i.name, subject: String(n), live: true }))
                await call(engine.wakeRun, { id: r.id, instance: i.name }).catch((e: unknown) => {
                  if (!(e instanceof Refused)) throw e;
                });
            const kept = [...found.filter(m => woken.has(m.id)), ...fresh].map(m => m.id);
            await writeFileUnder(dir, 'woken.json', JSON.stringify({ events: [...new Set(kept)], texts }));
          } finally {
            await writePendingOutcomes(i.name, { plugin: 'folder', call, files, log, open: openStatus });
          }
        };
        const watch = (poke: () => void) => watchEdits(tracker.dir, poke);
        const from = async () =>
          [
            ...(await call(engine.listRuns, { instance: i.name, live: true })),
            ...(await readKept().catch((e: Error) => (log(`${i.name} restore: ${e.message}`), []))),
          ]
            .filter(r => r.status === 'running' || r.status === 'waiting')
            .map(r => r.started)
            .toSorted()[0];
        return [[dir, () => ({ read: poll, from, everyMs: 60_000, watch })] as const];
      });
      for (const restore of restores) await restore();
      return { due: (await pollEach(files.dir, new Map(open))).due };
    },
  },
});

type IssueFrontmatter = Pick<Issue, 'title' | 'author' | 'labels'> &
  Partial<Omit<Issue, 'number' | 'body' | 'url' | 'pull'>>;

const isIssueFolder = (name: string) => /^\d+$/.test(name);

const isStatusFolder = (name: string) =>
  !isIssueFolder(name) && !/[/\\]/.test(name) && !['', '.', '..', 'origin.git'].includes(name) && !name.startsWith('.');

const findFolders = (dir: string) => readDirEntriesOrEmpty(dir).flatMap(f => (f.isDirectory() ? [f.name] : []));

export const findIssueNumbers = (dir: string) => {
  const folders = findFolders(dir);
  const nested = folders.filter(isStatusFolder).flatMap(s => findFolders(join(dir, s)));
  return [...new Set([...folders, ...nested].filter(isIssueFolder).map(Number))].toSorted((a, b) => a - b);
};

export const findIssueDir = (dir: string, n: number) => {
  const top = join(dir, String(n));
  if (existsSync(top)) return top;
  return (
    findFolders(dir)
      .filter(isStatusFolder)
      .map(s => join(dir, s, String(n)))
      .find(existsSync) ?? top
  );
};

const formatIssueFile = (front: Partial<Issue>, body: string) => `---\n${stringify(front)}---\n\n${body}\n`;

export const writeIssueFile = (dir: string, front: IssueFrontmatter, body: string, first = 1) =>
  runLocked(dir, async () => {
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
  });

const getIssuePath = (dir: string, n: number, name = 'issue.md') => join(findIssueDir(dir, n), name);

const readIssueFile = (dir: string, n: number, name: string) =>
  readFile(getIssuePath(dir, n, name), 'utf8').catch(readOrUndefined);

const readIssue = async (dir: string, n: number): Promise<Issue | undefined> => {
  const text = await readIssueFile(dir, n, 'issue.md');
  if (text === undefined) return undefined;
  const { data, body } = splitFrontmatter(text);
  const front = data as Partial<Issue>;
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

const folders = new Map<string, { lock: Semaphore.Semaphore; held: Map<string, Set<string>> }>();

type Workspace = { checkout: typeof Checkout.Type; call: RequestHost['call'] };

const makeFolder = (tracker: RequestHost['tracker']) => {
  if (!tracker?.dir) throw new TrackerError({ message: 'the folder tracker needs the folder of an instance' });
  const { dir, trust } = tracker;
  const kept = folders.get(resolve(dir)) ?? { lock: Semaphore.makeUnsafe(1), held: new Map() };
  folders.set(resolve(dir), kept);
  const { lock, held } = kept;
  const who = tracker.as ?? me;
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
    (await readTimeline(n))
      .map(m => {
        const trusted = m.trusted && (!trust || trust.includes(m.actor));
        if (!m.comment) return { ...m, trusted };
        const body = trusted || m.actor === me ? removeRunLink(m.comment.body) : formatWithheldNote(m.actor);
        return { ...m, trusted, comment: { ...m.comment, body } };
      })
      .flatMap(splitApprovalNote);
  const must = async (n: number) => {
    const t = await readIssue(dir, n);
    if (!t) throw new TrackerError({ status: 404, message: `no issue #${n}` });
    return t;
  };
  const io = <A>(f: () => Promise<A>) => attempt(() => runLocked(dir, f));
  const locked = <A>(f: () => Promise<A>) => lock.withPermits(1)(Effect.uninterruptible(io(f)));
  const git = (work: typeof Checkout.Type, ...args: string[]) =>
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
  const findPushProblem = async (work: Workspace, from: string, to: string) =>
    (await work.call(push.readChanges, { work: work.checkout, from, to })).problems[0];
  const rewind = async ({ checkout, call }: Workspace, tree: string, head: string) => {
    await call(push.writeRebasedTree, { work: checkout, tree });
    delete checkout.published;
    checkout.head = head;
  };
  const say = (m: Omit<Parameters<typeof writeTimelineEvent>[1], 'actor' | 'trusted'>) =>
    writeTimelineEvent(dir, { ...m, actor: who, trusted: who !== me });
  const tip = async (work: typeof Checkout.Type, branch: string) => {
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
    const number = await writeIssueFile(dir, { labels: [], author: who, ...front }, body);
    writePull(dir, number, pull);
    return number;
  };
  const writeDiff = async (work: typeof Checkout.Type, k: number, base: string, head: string) =>
    writeFile(getIssuePath(dir, k, 'diff.patch'), await git(work, 'diff', `${await tip(work, base)}...${head}`));
  const readOrigin = (...args: string[]) =>
    Effect.runPromise(
      Effect.mapError(readGit({ GIT_DIR: join(dir, 'origin.git') }, args), e => new TrackerError({ message: e.detail }))
    );
  const publish = async (
    { checkout: work, call }: Workspace,
    branch: string,
    was: string | undefined,
    head: string,
    tree: string,
    rebased?: true
  ) => {
    const lease = `--force-with-lease=refs/heads/${branch}:${was ?? ''}`;
    await git(work, 'push', '-q', lease, 'origin', `${head}:refs/heads/${branch}`);
    if (rebased) await call(push.writeRebasedTree, { work, tree });
    work.published = await call(push.writePublished, { work, tree, head });
    for (const pr of await readIssues(dir)) {
      if (pr.pull?.branch !== branch || pr.state !== 'open') continue;
      writeIssue(dir, { ...pr, pull: { ...pr.pull, head } });
      await writeDiff(work, pr.number, pr.pull.base, head);
    }
    return `${branch}@${head}`;
  };

  const apply = async (n: number, p: Proposal, workspace?: Workspace): Promise<Applied> => {
    const work = workspace?.checkout;
    const no = (reason: string, away?: true): Applied => ({ proposal: p, ok: false, reason, ...(away && { moved: away }) });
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
        const parent = p.under === undefined ? undefined : (await readEvents(n)).find(m => m.comment?.id === p.under);
        if (p.under !== undefined && !parent) return no(`no review comment ${p.under} on #${n}`);
        const { path, line } = parent?.comment ?? {};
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
        if (!work || !workspace) return no('a push needs a worktree');
        const reported = held.get(p.branch) ?? new Set<string>();
        held.set(p.branch, reported);
        const last = (await workspace.call(push.readPublished, { work }))?.sha;
        const was = await tip(work, p.branch).catch(() => undefined);
        const onto = last === undefined ? p.onto : undefined;
        if (onto && was !== (work.head ?? was)) return no(`${p.branch} moved to ${was}`, true);
        const parent = last ?? work.head ?? work.base;
        if (was && was !== parent) return no(`${p.branch} is at ${was}, the checkout builds on ${parent}`, true);
        const parents = onto ? (p.merge ? [parent, onto] : [onto]) : [parent];
        const { from, tree, held: left } = await workspace.call(push.writePushTree, { work, from: parent });
        if (left.length && tree === from) return { proposal: p, ...makePushResult(undefined, left, reported) };
        const problem = await findPushProblem(workspace, from, tree);
        if (problem) return no(problem);
        const head =
          !onto && tree === from
            ? parent
            : await git(work, 'commit-tree', tree, ...parents.flatMap(c => ['-p', c]), '-m', p.message);
        return {
          proposal: p,
          ...makePushResult(await publish(workspace, p.branch, was, head, tree), left, reported),
        };
      }
      case 'rebase': {
        if (!isAgentBranch(p.branch)) return no(`a rebase goes to a ${branchPrefix} branch`);
        if (!work || !workspace) return no('a rebase needs a worktree');
        const was = await tip(work, p.branch);
        if (p.head && was !== p.onto) return no(`${p.branch} moved to ${was}`, true);
        if (await git(work, 'rev-list', '--merges', `${p.from}..${p.head ?? was}`))
          return no(`${p.branch} contains merge commits; rebase it by hand`);
        let head = p.onto;
        let tree = await git(work, 'rev-parse', `${head}^{tree}`);
        for (const commit of (await git(work, 'rev-list', '--reverse', '--no-merges', `${p.from}..${p.head ?? was}`))
          .split('\n')
          .filter(Boolean)) {
          const { to: next, files } = await workspace.call(push.mergeTree, {
            work,
            onto: tree,
            head: `${commit}^{tree}`,
            base: `${commit}~1^{tree}`,
          });
          if (files.length > 0) {
            if (p.head) await rewind(workspace, next, p.onto);
            return no(`${p.branch} conflicts with ${p.onto}`);
          }
          if (next === tree) continue;
          if (p.head) {
            tree = next;
            continue;
          }
          const problem = await findPushProblem(workspace, tree, next);
          if (problem) return no(problem);
          const message = await git(work, 'log', '-1', '--format=%B', commit);
          head = await git(work, 'commit-tree', next, '-p', head, '-m', message);
          tree = next;
        }
        if (p.head) {
          await rewind(workspace, tree, p.onto);
          return { proposal: p, ok: true };
        }
        const url = await publish(workspace, p.branch, was, head, tree, true);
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
        const ref = `refs/heads/${p.branch}`;
        const head = await (work ? tip(work, p.branch) : readOrigin('rev-parse', '--verify', ref)).catch(() => '');
        if (!head) return no(`branch ${p.branch} is not pushed`);
        const k = await open({ title: p.title, body, pull: { branch: p.branch, base: p.base, head } });
        if (work) await writeDiff(work, k, p.base, head);
        else await writeFile(getIssuePath(dir, k, 'diff.patch'), await readOrigin('diff', `refs/heads/${p.base}...${head}`));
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

  return {
    dir,
    read: (n: number) => io(async () => ({ ...shown(await must(n)), events: await readIssueEvents(n) })),
    find: ({ query, limit, ...filter }: SubjectFilter) =>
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
          ),
    events: (cursor: string) =>
      io(async () =>
        (await Promise.all(findIssueNumbers(dir).map(readIssueEvents)))
          .flat()
          .filter(m => m.at > cursor)
          .toSorted((a, b) => a.at.localeCompare(b.at))
      ),
    readPull: (n: number, branch: string | undefined) =>
      attempt(async () => {
        const pull = findPull(await readIssues(dir), n, branch);
        return pull && { number: pull.number, diff: readRecordSync(getIssuePath(dir, pull.number, 'diff.patch')) };
      }),
    base: readGit({ GIT_DIR: join(dir, 'origin.git') }, ['symbolic-ref', 'HEAD']).pipe(
      Effect.map(out => out.replace(/^refs\/heads\//, '')),
      Effect.mapError(e => new TrackerError({ message: e.detail }))
    ),
    write: (
      { proposal, link, checkout }: Rpc.Payload<typeof WriteSubject>,
      host: SubjectBinding & Partial<Pick<RequestHost, 'call'>>
    ) =>
      Effect.map(
        locked(() =>
          apply(
            Number(host.subject.id),
            makePostableProposal(proposal, link).posted,
            checkout && host.call && { checkout, call: host.call }
          )
        ),
        a => ({ ...a, proposal, ...(checkout && { checkout: Struct.pick(checkout, ['head', 'published']) }) })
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
    setHeader: ({ header, runs }: Rpc.Payload<typeof SetHeader>, { subject }: SubjectBinding) =>
      locked(async () => {
        const t = await must(Number(subject.id));
        const body = makeBodyWithStatus(t.body, header);
        if (body !== t.body) writeIssue(dir, { ...t, body });
        if (runs) writeFileAtomic(getIssuePath(dir, t.number, 'runs.json'), runs);
      }),
    restore: locked(async () => {
      const open = (await readIssues(dir)).filter(t => t.state === 'open');
      const read = async (n: number) =>
        parseJson(
          Schema.Array(JsonValue),
          (await readIssueFile(dir, n, 'runs.json')) ?? '[]',
          getIssuePath(dir, n, 'runs.json')
        ).filter((r): r is typeof Checkpoint.Type => Schema.is(Checkpoint)(r) && r.subject.id === String(n));
      return (await Promise.all(open.map(t => read(t.number)))).flat();
    }),
    reviewPull: ({ branch, kind, comment }: Rpc.Payload<typeof PullReview>, { subject }: SubjectBinding) =>
      locked(async () => {
        const n = Number(subject.id);
        const pull = findPull(await readIssues(dir), n, branch);
        if (!pull) throw new Error(`#${n} has no pull request`);
        if (kind !== 'comment' && pull.state !== 'open') throw new Error(`#${n} has no open pull request`);
        await say({ issue: pull.number, kind, comment });
      }),
    mergePull: ({ branch }: Rpc.Payload<typeof PullMerge>, { subject }: SubjectBinding) =>
      locked(async () => {
        const n = Number(subject.id);
        const pr = findPull(await readIssues(dir), n, branch);
        if (!pr || pr.state !== 'open') throw new Error(`#${n} has no open pull request`);
        const { base, branch: from, head } = pr.pull;
        const i = { tracker: dir };
        const at = await runTrackerGit(i, ['rev-parse', `refs/heads/${base}`]);
        if (!(await isAncestor(i, at, head)))
          throw new Error(`${base} moved since ${from} branched; review ${n} changes "rebase" first`);
        await runTrackerGit(i, ['update-ref', `refs/heads/${base}`, head, at]);
        const merged = await apply(pr.number, { kind: 'merge', number: pr.number, head });
        if (!merged.ok) throw new Error(merged.reason ?? 'merge was refused');
        for (const t of (await readIssues(dir)).filter(t => t.state === 'open'))
          if (t.pull?.base === from) writePull(dir, t.number, { ...t.pull, base });
        return { base, head, branch: from };
      }),
    close: ({ branch }: Rpc.Payload<typeof SubjectClose>, { subject }: SubjectBinding) =>
      locked(async () => {
        const n = Number(subject.id);
        const issues = await readIssues(dir);
        const open = new Set(issues.filter(t => t.state === 'open').map(t => t.number));
        const closed = [...new Set([n, findPull(issues, n, branch)?.number ?? n])].filter(k => open.has(k));
        for (const k of closed) {
          writeIssue(dir, { ...(await must(k)), state: 'closed' });
          await say({ issue: k, kind: 'closed' });
        }
        return closed;
      }),
    exportPull: ({ branch, checkout, ...to }: Rpc.Payload<typeof PullExport>, { subject }: SubjectBinding) =>
      attempt(async () => {
        const pr = findPull(await readIssues(dir), Number(subject.id), branch);
        return pr && writePullToRepo(dir, checkout, pr, to);
      }),
  };
};

const succeeds = (run: Promise<unknown>) =>
  run.then(
    () => true,
    () => false
  );

const writePullToRepo = async (
  dir: string,
  checkout: string,
  pr: Issue & Required<Pick<Issue, 'pull'>>,
  to: Pick<Rpc.Payload<typeof PullExport>, 'as' | 'patch' | 'auto'>
): Promise<Rpc.Success<typeof PullExport>> => {
  const i = { tracker: dir };
  const home = dirname(dir);
  const { branch, base, head } = pr.pull;
  const stat = await runTrackerGit(i, ['diff', '--stat', '--no-ext-diff', '--no-textconv', `refs/heads/${base}...${head}`]);
  if (to.patch && pr.state === 'merged') return { why: `#${pr.number} is merged into ${base}` };
  if (to.patch) {
    const patch = await runTrackerGit(i, ['format-patch', '--stdout', `refs/heads/${base}..${head}`]);
    await writeFile(resolve(to.patch), `${patch}\n`, { flag: 'wx' });
    return { ref: resolve(to.patch), base, stat };
  }
  const saved = readInstance(dirname(home), basename(home));
  if (!saved) throw new Error(`no instance at ${home}`);
  if (saved.readonly) return { why: `agentgraph does not write to ${checkout}; pass --patch <file>` };
  const name = to.as ?? branch;
  const ref = `refs/heads/${name}`;
  if (!isAgentBranch(name)) return { why: `${name} is not an ${branchPrefix} branch` };
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head) || !(await succeeds(runGit({}, ['check-ref-format', ref]))))
    return { why: `${name} is not a branch` };
  const current = await runRepoGit(checkout, ['rev-parse', '-q', '--verify', ref], [1]);
  if (current === head) return { ref: name, base, stat };
  const exported = saved.exported[ref];
  if (current && current !== exported) return { why: `${name} in your repo moved since agentgraph wrote it` };
  if (!current && exported && to.auto)
    return {
      why: `${name} was deleted in your repo; agi export ${pr.number}${formatInstanceFlags(checkout, dirname(home), basename(home))} writes it again`,
    };
  const checkedOut = (await runRepoGit(checkout, ['worktree', 'list', '--porcelain'])).split('\n');
  if (checkedOut.includes(`branch ${ref}`)) return { why: `${name} is checked out in your repo` };
  const haves: string[] = [];
  for (const at of [await runTrackerGit(i, ['rev-parse', '-q', '--verify', 'refs/agentgraph/repo'], [1]), exported])
    if (at && (await succeeds(runRepoGit(checkout, ['cat-file', '-e', `${at}^{commit}`])))) haves.push(at);
  const list = await runTrackerGit(i, ['rev-list', '--objects', head, '--not', ...haves]);
  const keep = list ? await sendPack(dir, checkout, list) : undefined;
  try {
    await runRepoGit(checkout, ['rev-list', '--objects', '--quiet', head, '--not', '--all']);
    await runRepoGit(checkout, ['update-ref', '--no-deref', '-m', 'agentgraph export', ref, head, current]);
  } finally {
    if (keep) await rm(keep, { force: true });
  }
  const now = readInstance(dirname(home), basename(home)) ?? saved;
  writeInstance({ ...now, exported: { ...now.exported, [ref]: head } });
  return { ref: name, base, stat };
};

const sendPack = async (dir: string, checkout: string, list: string) => {
  const packs = await runRepoGit(checkout, ['rev-parse', '--path-format=absolute', '--git-path', 'objects/pack']);
  const pack = await Effect.runPromise(
    hostGit({ GIT_DIR: join(dir, 'origin.git') }, ['pack-objects', '-q', '--stdout'], { input: list })
  );
  const [, id] =
    /^keep\t(\w+)$/m.exec(
      await runGit({}, ['-C', checkout, 'index-pack', '--stdin', '--strict', '--keep=agentgraph export'], [], pack)
    ) ?? [];
  if (!id) throw new Error(`git index-pack kept no pack in ${checkout}`);
  return join(packs, `pack-${id}.keep`);
};

type Written = Effect.Effect<Rpc.Success<typeof WriteSubject>, TrackerError>;
type WrapWrite = (payload: Rpc.Payload<typeof WriteSubject>, subject: Subject, send: Written) => Written;

export const folder = (wrap: WrapWrite = (_, __, send) => send) => ({
  ...takeStarts,
  ...makePlugin({
    name: 'folder',
    env: ['AGENTGRAPH_TRACKER_DIR'],
    triggers: { ...reviewTriggers, closed: closedTrigger },
    cli: verbs,
    handles: {
      ...takeStarts.handles,
      ...makeSubjectHandlers({
      read: (_, { tracker, subject }) => makeFolder(tracker).read(readIssueNumber(subject)),
      find: (filter, { tracker }) => makeFolder(tracker).find(filter),
      events: ({ cursor }, { tracker }) => makeFolder(tracker).events(cursor),
      base: (_, { tracker }) => makeFolder(tracker).base,
      readPull: ({ branch }, { tracker, subject }) => makeFolder(tracker).readPull(readIssueNumber(subject), branch),
      write: (payload, host) =>
        wrap(
          payload,
          host.subject,
          Effect.tap(makeFolder(host.tracker).write(payload, host), a =>
            Effect.promise(async () =>
              a.ok && payload.link
                ? removeReplaced(payload.proposal, { run: payload.link.run, issue: Number(host.subject.id) }, host)
                : undefined
            )
          )
        ),
      findWrite: (payload, host) => makeFolder(host.tracker).findWrite(payload, host),
      setStatus: (payload, host) => makeFolder(host.tracker).setStatus(payload, host),
      setHeader: (payload, host) => makeFolder(host.tracker).setHeader(payload, host),
      status: ({ run }, { call }) =>
        Effect.tryPromise({
          try: () => readIssueStatus(run, { plugin: 'folder', call, open: openStatus }),
          catch: e => new TrackerError({ message: `status of run ${run.id}: ${String(e)}` }),
        }),
      reviewPull: (payload, host) => makeFolder(host.tracker).reviewPull(payload, host),
      mergePull: (payload, host) => makeFolder(host.tracker).mergePull(payload, host),
      exportPull: (payload, host) => makeFolder(host.tracker).exportPull(payload, host),
      close: (payload, host) => makeFolder(host.tracker).close(payload, host),
      tracker: (_, { tracker }) => {
        const mirror = join(makeFolder(tracker).dir, 'origin.git');
        return Effect.succeed({ origin: mirror, mirror, local: true as const });
      },
      }),
    },
  }),
});

export default folder();

export const makeFolderLayer = (dir: string, as?: string, trust?: readonly string[], wrap?: WrapWrite) => {
  const handles = folder(wrap).handles ?? {};
  const table = makeHandlers([
    { name: 'folder', handles },
    { name: 'git', handles: git.handles ?? {} },
  ]);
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

export const writeComment = (dir: string, as: string, n: number, body: string) =>
  Effect.runPromise(
    makeFolder({ plugin: 'folder', dir, as })
      .write({ proposal: { kind: 'comment', body } }, { subject: { plugin: 'folder', id: String(n) }, operation: randomUUID() })
      .pipe(
        Effect.filterOrFail(
          applied => applied.ok,
          applied => new TrackerError({ message: applied.reason ?? 'comment was refused' })
        )
      )
  );
