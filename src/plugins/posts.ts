import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Effect } from 'effect';
import {
  type Applied,
  type IssueStatus,
  issueStatuses,
  labelPrefix,
  makeStudioRunUrl,
  type RunLink,
} from '../event.ts';
import { gitIdentity, readGit } from '../git.ts';
import type { Proposal } from '../proposal.ts';
import type { Checkout } from '../types.ts';

const makeStudioRunUrlAt = (studio: string, run: string, at: string) => `${makeStudioRunUrl(studio, run)}?at=${at}`;

const formatBodyWithRunLink = (body: string, mark: RunLink, at: string, studio = '') => {
  const fields = Object.entries({ ...mark, at })
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${v.replace(/[^\w.:-]/g, '')}`);
  const url = studio && mark.run ? makeStudioRunUrlAt(studio, mark.run, at) : undefined;
  return `${formatRunMark(removeRunLink(body), url)}\n<!-- agentgraph ${fields.join(' ')} -->`;
};

export const makePostableProposal = (
  p: Proposal,
  mark?: RunLink,
  studio?: string
): { posted: Proposal; at?: string } => {
  if (!('body' in p)) return { posted: p };
  if (!mark) return { posted: { ...p, body: removeRunLink(p.body) } };
  const at = new Date().toISOString();
  return { posted: { ...p, body: formatBodyWithRunLink(p.body, mark, at, studio) }, at };
};

export const isPostedBy = (body: string, operation: string) => body.includes(` operation=${operation} `);

export const makeStatusLabel = (
  to: IssueStatus,
  names: Partial<Record<IssueStatus, string>> = Object.fromEntries(issueStatuses.map(s => [s, `${labelPrefix}${s}`]))
): Proposal => ({
  kind: 'label',
  add: names[to] === undefined ? [] : [names[to]],
  remove: Object.values(names).filter(name => name !== names[to]),
});

export const whyUnpushable = (path: string, modes: string[]) =>
  modes.some(mode => !['100644', '100755', '000000'].includes(mode))
    ? `${path} has mode ${modes.join(' to ')}; only regular files can be pushed`
    : /^\.github\//i.test(path) || /(^|\/)\.git(\/|$)/i.test(path)
      ? `${path} is under .github/ or .git/`
      : undefined;

const published = 'refs/worktree/published';
const readWorktreeGit = (work: typeof Checkout.Type) => {
  const admin = join(work.git.GIT_DIR, 'worktrees', basename(work.dir));
  return existsSync(admin) ? { ...work.git, GIT_DIR: admin } : work.git;
};

const readPublishedCommit = (work: typeof Checkout.Type) =>
  readGit(readWorktreeGit(work), ['rev-parse', '--verify', '-q', published]).pipe(Effect.orElseSucceed(() => ''));

export const commitPublishedTree = (work: typeof Checkout.Type, tree: string, head: string) =>
  Effect.gen(function* () {
    const was = yield* readPublishedCommit(work);
    const commit = yield* readGit(work.git, [...gitIdentity, 'commit-tree', tree, '-m', `Published work\n\n${head}`]);
    yield* readGit(readWorktreeGit(work), ['update-ref', published, commit, was]);
    work.published = commit;
  });

export const readPublished = (work: typeof Checkout.Type) =>
  Effect.flatMap(readPublishedCommit(work), commit =>
    commit
      ? Effect.map(readGit(work.git, ['log', '-1', '--format=%T %b', commit]), out => {
          const [tree = '', sha = ''] = out.split(' ');
          return { tree, sha };
        })
      : Effect.succeed(undefined)
  );

export const writeRebasedTree = (work: typeof Checkout.Type, tree: string, head: string) =>
  Effect.gen(function* () {
    yield* readGit(work.git, ['read-tree', '-u', '--reset', tree]);
    const was = yield* readPublishedCommit(work);
    if (was) yield* readGit(readWorktreeGit(work), ['update-ref', '-d', published, was]);
    delete work.published;
    work.head = head;
  });

export const writePushTree = (work: Pick<Checkout, 'git'>, from: string) =>
  Effect.gen(function* () {
    yield* readGit(work.git, ['add', '-A']);
    const tree = yield* readGit(work.git, ['write-tree']);
    const held = (yield* readGit(work.git, [
      'diff-tree',
      '-r',
      '--name-only',
      '--no-renames',
      from,
      tree,
      '--',
      '.github',
    ]))
      .split('\n')
      .filter(Boolean);
    if (!held.length) return { tree, held };
    yield* readGit(work.git, ['reset', '-q', from, '--', '.github']);
    return { tree: yield* readGit(work.git, ['write-tree']), held };
  });

export const makePushResult = (
  url: string | undefined,
  held: string[],
  reported: Set<string>
): Omit<Applied, 'proposal'> => {
  const fresh = held.filter(f => !reported.has(f));
  for (const path of held) reported.add(path);
  return {
    ok: fresh.length === 0,
    held,
    ...(url && { url }),
    ...(fresh.length > 0 && {
      reason: `${url ? `Pushed ${url}.` : 'Nothing pushed.'} Not pushed: ${fresh.map(f => `\`${f}\``).join(', ')}. Files under .github/ need a maintainer; do not claim they were added.`,
    }),
  };
};

export const formatRunMark = (text: string, url?: string) => {
  const mark = url ? `[⁂](${url.replaceAll('(', '%28').replaceAll(')', '%29')})` : '⁂';
  const trimmed = text.trimEnd();
  return trimmed ? `${trimmed}\n\n${mark}` : mark;
};

const statusSection = /<!-- agentgraph status -->\n?([\s\S]*?)\n?(?:<!-- end agentgraph status -->|$)\s*/;

export const getStatusHeader = (body: string) => statusSection.exec(body)?.[1] ?? '';

export const makeBodyWithStatus = (body: string, header: string) => {
  const text = body.replace(statusSection, '').trimStart();
  return [header && `<!-- agentgraph status -->\n${header}\n<!-- end agentgraph status -->`, text]
    .filter(Boolean)
    .join('\n\n');
};

export const removeRunLink = (body: string) =>
  body
    .replace(statusSection, '')
    .replace(/<!--\s*agentgraph\b[\s\S]*?(?:-->|$)|[ \t]*\[⁂\]\([^)]*\)/g, '')
    .replace(/<details><summary>(?:<a href="[^"]*">⁂<\/a>|⁂)<\/summary>\s*<\/details>/g, '')
    .replace(/\s*⁂\s*$/, '')
    .trimEnd();
