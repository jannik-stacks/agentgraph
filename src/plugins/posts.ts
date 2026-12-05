import {
  type Applied,
  formatEventKey,
  labelPrefix,
  makeStudioRunUrl,
  readIssueNumber,
  type RunLink,
} from '../event.ts';
import { type IssueStatus, issueStatuses } from './status.ts';
import type { Proposal } from '../proposal.ts';
import type { Run } from '../types.ts';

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

export const makePushResult = (
  url: string | undefined,
  held: readonly string[],
  reported: Set<string>
): Omit<Applied, 'proposal'> => {
  const fresh = held.filter(f => !reported.has(f));
  for (const path of held) reported.add(path);
  return {
    ok: fresh.length === 0,
    held: [...held],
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

export const findAnswered = ({ replyTo = [] }: Pick<Run, 'replyTo'>, key?: string) =>
  replyTo.find(s => (key === undefined ? replyTo.length === 1 : formatEventKey(s.issue, s) === key));

export const findAnsweredKey = (run: Pick<Run, 'replyTo'>, key?: string) => {
  const a = findAnswered(run, key);
  return a && formatEventKey(a.issue, a);
};

export const pickCommentPlaces = (
  run: Pick<Run, 'replyTo' | 'subject'>,
  proposals: readonly Proposal[],
  to?: number,
  aside?: boolean
) => {
  const threads = new Set(proposals.flatMap(p => (p.kind === 'comment' && p.under !== undefined ? [p.under] : [])));
  const open = (run.replyTo ?? []).filter(s => s.under === undefined || !threads.has(s.under));
  const n = readIssueNumber(run.subject);
  const places = open.length > 0 ? open : [{ issue: run.replyTo?.[0]?.issue ?? to ?? n }];
  const place = places.find(s => s.under === undefined) ?? places.at(-1)!;
  return proposals.map((p): [number, Proposal, string | undefined] => {
    if (p.kind !== 'comment') return [n, p, undefined];
    const answered = aside ? findAnswered(run, p.under) : undefined;
    if (answered) {
      const { under: _under, ...reply } = p;
      return [
        answered.issue,
        answered.under === undefined ? reply : { ...reply, under: answered.under },
        formatEventKey(answered.issue, answered),
      ];
    }
    return p.under !== undefined
      ? [run.replyTo?.find(s => s.under === p.under)?.issue ?? to ?? n, p, undefined]
      : [place.issue, { ...p, ...(place.under !== undefined && { under: place.under }) }, undefined];
  });
};
