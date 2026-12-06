import { Schema } from 'effect';
import type { Rpc } from 'effect/rpc';
import { formatSqueezed } from '../context.ts';
import { type Event, formatEventKey, type Issue, isAddable, PositiveInt } from '../event.ts';
import type { NewsCursor } from '../schemas.ts';
import { getEvents, type IssueWithPull, type ReadContext } from '../subjects.ts';
import { isCommand, unmarkedNote } from '../verbs.ts';
import { formatParagraphs } from '../workflow.ts';

const cap = 20_000;

const formatEventLine = (m: Event): string => {
  const c = m.comment;
  const detail = c
    ? `${c.path ? ` on ${c.path}${c.line ? `:${c.line}` : ''}, id ${c.under ?? c.id}` : ''}: ${c.body}`
    : '';
  const who = `@${m.actor}`;
  switch (m.kind) {
    case 'comment':
      return `${who}${detail}`;
    case 'approved':
      return `${who} approved${detail}`;
    case 'changes_requested':
      return `${who} requested changes${detail}`;
    case 'review_requested':
      return `${who} asked ${m.reviewer ?? 'someone'} for a review`;
    case 'commit':
      return `${who} pushed ${m.commit?.sha.slice(0, 7)} ${m.commit?.title}`;
    case 'check':
      return `check ${m.check?.name}: ${m.check?.conclusion}`;
    case 'label':
      return `${who} added the label ${m.label}`;
    case 'unlabel':
      return `${who} removed the label ${m.label}`;
    case 'field':
      return `${who} set ${m.field?.field} to ${m.field?.value} on project ${m.field?.project}`;
    case 'closed':
    case 'merged':
    case 'reopened':
      return `${who} ${m.kind} it${m.label ? ` with the label ${m.label}` : ''}`;
  }
};

const timeline = (t: IssueWithPull, keep: (m: Event) => boolean) =>
  getEvents(t)
    .filter(keep)
    .sort((a, b) => a.at.localeCompare(b.at))
    .map(m => (t.pull ? `#${m.on ?? m.issue} ${formatEventLine(m)}` : formatEventLine(m)));

export function formatContext(t: IssueWithPull, shown: Event[] = []): string {
  const pull = t.pull;
  const heads = [
    `## #${t.issue.number} ${t.issue.title}\n\n${t.issue.body}`,
    pull &&
      `## Pull request #${pull.number} ${pull.title}\n\n${pull.pull?.branch} into ${pull.pull?.base}\n\n${pull.body}`,
  ].filter(Boolean);
  const lines = timeline(t, m => !isEngineStatus(m) && !shown.includes(m));
  let size = [...heads, ...lines].join('\n\n').length;
  for (let i = 0; i < lines.length && size > cap; i++) {
    const short = `${lines[i]!.split('\n')[0]!.slice(0, 120)} ...`;
    if (short.length >= lines[i]!.length) continue;
    size -= lines[i]!.length - short.length;
    lines[i] = short;
  }
  return formatParagraphs([...heads, lines.length > 0 && `## Timeline\n\n${lines.join('\n\n')}`]);
}

const thread = (m: Event) => m.comment?.under ?? (m.comment?.path !== undefined ? m.comment.id : undefined);

const isEngineStatus = (m: Event) => m.bot && (m.kind === 'label' || m.kind === 'unlabel');

type RunInput = NonNullable<Rpc.Payload<typeof ReadContext>['run']>;

export function formatRequest(t: IssueWithPull, run: Pick<RunInput, 'started' | 'sessions'>, since: string) {
  const { started } = run;
  const events = getEvents(t).toSorted((a, b) => a.at.localeCompare(b.at));
  const requests = events.filter(m => m.trusted && m.comment !== undefined && m.at === started);
  if (requests.length === 0) return { text: '', shown: [] };
  const looked = Object.values(run.sessions)
    .flatMap(s => s.newsCursor?.at ?? [])
    .toSorted()[0];
  const threads = new Set(requests.map(thread).filter(Boolean));
  const around = events.filter(m => !requests.includes(m) && threads.has(thread(m)));
  const requested = events.filter(
    m =>
      requests.includes(m) ||
      (m.trusted &&
        !m.bot &&
        m.comment &&
        !isCommand(m) &&
        !around.includes(m) &&
        m.at > since &&
        (looked === undefined || m.at <= looked))
  );
  const before = around.filter(m => m.at < started);
  const after = around.filter(m => m.at > started);
  return {
    text: formatParagraphs([
      `## What you were asked\n\n${requested.map(formatEventLine).join('\n\n')}`,
      requests.some(m => !m.call) && unmarkedNote,
      before.length > 0 && `Earlier in its review thread:\n\n${before.map(formatEventLine).join('\n\n')}`,
      after.length > 0 && `Later in its review thread:\n\n${after.map(formatEventLine).join('\n\n')}`,
    ]),
    shown: [...requested, ...around],
  };
}

export function formatNews(t: IssueWithPull, cursor: NewsCursor): { text: string; cursor: NewsCursor } {
  const pull = (t.pull ?? t.issue).pull;
  const moved = pull?.baseSha !== undefined && cursor.base !== undefined && pull.baseSha !== cursor.base;
  const events = getEvents(t);
  const answered = (m: Event) =>
    thread(m) !== undefined && events.some(b => b.bot && b.at > m.at && thread(b) === thread(m));
  const lines = [
    moved && `The base ${pull.base} moved to ${pull.baseSha!.slice(0, 7)}.`,
    ...timeline(t, m => m.at > cursor.at && (m.kind === 'check' || (!m.bot && !answered(m)))),
  ].filter(Boolean);
  const at = events.reduce((at, m) => (m.at > at ? m.at : at), cursor.at);
  return {
    text: lines.length > 0 ? `## New since you last looked\n\n${lines.join('\n\n')}` : '',
    cursor: { at, ...(pull?.baseSha !== undefined && { base: pull.baseSha }) },
  };
}

const formatFiledIssues = (listing: readonly Issue[], source: number) => {
  const listed = listing.filter(t => isAddable(t, 'follow-up', source) || isAddable(t, 'graph', source));
  return listed.length > 0
    ? `Open follow-up and graph issues. To add to one, propose an issue with its exact title:\n${listed.map(t => `- #${t.number} ${t.title}`).join('\n')}`
    : undefined;
};

const formatRemark = (m: Event) =>
  m.comment?.path
    ? formatEventLine({ ...m, comment: { ...m.comment, under: formatEventKey(m.on ?? m.issue, m) } })
    : `id ${formatEventKey(m.on ?? m.issue, m)}, ${formatEventLine(m)}`;

type Gain = NonNullable<Rpc.Payload<typeof ReadContext>['gain']>;

const formatBaseGain = ({ base, from, onto, log, diff, issues, tried }: Gain) => {
  const pick = (numbers: number[]) => {
    const wanted = [...new Set(numbers)].slice(0, 10);
    return {
      need: wanted.filter(n => Schema.is(PositiveInt)(n) && !tried.includes(n)),
      found: wanted.flatMap(n => issues.filter(t => t.number === n)),
    };
  };
  const named = pick([...log.matchAll(/(?<![\w/])#(\d+)\b/g)].map(m => Number(m[1])));
  if (named.need.length) return { need: named.need };
  const closed = pick(
    named.found
      .flatMap(t => (t.pull ? [...t.body.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)/gi)] : []))
      .map(m => Number(m[1]))
      .filter(n => !named.found.some(t => t.number === n))
  );
  if (closed.need.length) return { need: closed.need };
  return {
    gain: [
      '## What the base gained',
      `${base} moved from ${from.slice(0, 7)} to ${onto.slice(0, 7)} since this change was written. Read why before you judge or change anything that touches it.`,
      ...[...named.found, ...closed.found].map(
        t => `### #${t.number} ${t.title} (${t.pull ? 'pull request' : 'issue'})\n\n${formatSqueezed(t.body, 4000)}`
      ),
      `### Commits\n\n${formatSqueezed(log, 8000)}`,
      `### Diff\n\n\`\`\`diff\n${formatSqueezed(diff, 60_000)}\n\`\`\``,
    ].join('\n\n'),
  };
};

export const mergeCalls = ({ calls = [], ...read }: IssueWithPull): IssueWithPull => {
  const add = (t: IssueWithPull['issue']) => {
    const own = calls.filter(m => ((m.on ?? m.issue) === read.pull?.number) === (t === read.pull));
    const findStart = (m: Event) =>
      own.find(c => c.call?.verb === 'start' && c.comment?.id && c.comment.id === m.comment?.id);
    const events = t.events.map(m => {
      const start = findStart(m);
      return start?.call ? { ...m, call: start.call } : m;
    });
    return { ...t, events: [...events, ...own.filter(c => !t.events.some(m => findStart(m) === c))] };
  };
  return { issue: add(read.issue), ...(read.pull && { pull: add(read.pull) }) };
};

export const formatSubjectContext = (
  { read, cursors = [], gain, ...rest }: Rpc.Payload<typeof ReadContext>,
  subject: string
): Rpc.Success<typeof ReadContext> => {
  const t = read && mergeCalls(read);
  return {
    context: '',
    ...(t && formatThread(t, rest, subject)),
    news: t ? cursors.map(cursor => formatNews(t, cursor)) : [],
    ...(gain && formatBaseGain(gain)),
  };
};

const formatThread = (
  t: IssueWithPull,
  { listing, run, remarks = [], aside }: Omit<Rpc.Payload<typeof ReadContext>, 'read' | 'cursors' | 'gain'>,
  subject: string
) => {
  const request = run && formatRequest(t, run, run.since);
  const filed = listing && formatFiledIssues(listing, t.issue.number);
  return {
    context: formatContext(t),
    ...(request && { request: { text: request.text, context: formatContext(t, request.shown) } }),
    ...(filed && { filed }),
    ...(run?.branch !== undefined && {
      branch: `Work on the branch ${run.branch}; pull requests go into ${run.base}.`,
      ...(!run.pulled && { ask: `No pull request is open for branch ${run.branch}. Open one, or say what to do.` }),
    }),
    ...(run?.answering && {
      answer:
        'A comment started this run. When it does not ask for work, answer it with comments only; that ends the run. When a later reply already settles it, call no tool.',
    }),
    ...(aside && {
      header: formatParagraphs([
        `A person said this on #${subject}${aside.pr ? ` or its pull request #${aside.pr.number}` : ''}${aside.open ? ` while the run waits at ${aside.step}` : ''}:\n\n${remarks.map(formatRemark).join('\n\n')}`,
        `This checkout is ${aside.open ? 'the pull request head' : (aside.ref ?? 'the base branch')}; anything you change here is thrown away.`,
        'Decide from what they said what it needs: a reply, separate work in a follow-up issue, a change to this code, or nothing. Saying nothing is fine: then call no tool.',
        aside.open
          ? 'When it asks for a change to this code, or you find one is needed, call back with why.'
          : aside.pr
            ? `The run has ended and #${aside.pr.number} is ${aside.pr.state}, so code can no longer change there.`
            : 'The run has ended, so code can no longer change from here.',
        'The engine adds a link to each issue you file to your reply.',
        'Use your tools: comment with under set to the id of the comment you answer, issue with relation follow-up and under set to the id of the comment that asked for it, back with why.',
      ]),
    }),
  };
};
