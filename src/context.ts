import { formatSpend } from './trace.ts';
import { makeStudioRunUrl, type Event, type Issue, type IssueStatus, type Subject } from './event.ts';
import { formatFailedTryFeedback, formatParagraphs, formatReportedText } from './workflow.ts';
import { isCommand, unmarkedNote } from './verbs.ts';
import type { Syntax } from './plugin.ts';
import { formatReason, type CheckEntry, type Run, type NewsCursor, type Trace } from './types.ts';

export type IssueWithPull = { issue: Issue & { events: Event[] }; pull?: Issue & { events: Event[] } };

const cap = 20_000;

export const formatEventLine = (m: Event): string => {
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
    case 'column':
      return `${who} moved it to ${m.column?.name} on project ${m.column?.project}`;
    case 'closed':
    case 'merged':
    case 'reopened':
      return `${who} ${m.kind} it${m.label ? ` with the label ${m.label}` : ''}`;
    case 'trigger':
      return `plugin ${m.plugin} started ${m.trigger?.workflow} by ${m.trigger?.key}`;
  }
};

const timeline = (t: IssueWithPull, keep: (m: Event) => boolean) =>
  getEvents(t)
    .filter(keep)
    .sort((a, b) => a.at.localeCompare(b.at))
    .map(m => (t.pull ? `#${m.issue} ${formatEventLine(m)}` : formatEventLine(m)));

export function context(t: IssueWithPull, shown: Event[] = []): string {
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

export const getEvents = (t: Pick<IssueWithPull, 'issue' | 'pull'>) => [t.issue, t.pull].flatMap(x => x?.events ?? []);

const thread = (m: Event) => m.comment?.under ?? (m.comment?.path !== undefined ? m.comment.id : undefined);

const isEngineStatus = (m: Event) => m.bot && (m.kind === 'label' || m.kind === 'unlabel');

export function formatRequest(t: IssueWithPull, run: Pick<Run, 'started' | 'sessions'>, since: string) {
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

export function formatNews(t: IssueWithPull, cursor: NewsCursor): { text: string; newsCursor: NewsCursor } {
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
    newsCursor: { at, ...(pull?.baseSha !== undefined && { base: pull.baseSha }) },
  };
}

const findRunStatus = (run: Run, runs: Run[], pulled: boolean): IssueStatus =>
  run.status === 'running' ||
  runs.some(r => r.parent === run.id && run.waiting && 'id' in run.waiting && run.waiting.id === r.id)
    ? 'working'
    : run.status === 'waiting'
      ? run.reason || run.waiting || !pulled
        ? 'needs-answer'
        : 'needs-review'
      : run.status;

const sortWorkLast = (runs: Run[], router?: string) =>
  runs.toSorted((a, b) => +(a.workflow !== router) - +(b.workflow !== router) || a.started.localeCompare(b.started));

export const findIssueStatus = (runs: Run[], pulled: boolean, router?: string): IssueStatus | undefined => {
  const all = sortWorkLast(runs, router).map(r => findRunStatus(r, runs, pulled));
  return (['needs-answer', 'needs-review', 'working'] as const).find(s => all.includes(s)) ?? all.at(-1);
};

const formatUpdate = (text: string, run: Run, pull?: string, studio?: string) =>
  formatParagraphs([
    text,
    [pull && `Pull request: ${pull}`, studio && `Run: ${makeStudioRunUrl(studio, run.id)}`].filter(Boolean).join('\n'),
  ]);

export function proposeQuestion(
  before: Run | undefined,
  run: Run,
  t: IssueWithPull,
  runs: Run[],
  studio?: string,
  syntax?: Pick<Syntax, 'format' | 'verbs'>,
  label?: string
) {
  const reason = formatReason(run);
  if (
    run.status !== 'waiting' ||
    reason === undefined ||
    findRunStatus(run, runs, true) !== 'needs-answer' ||
    (before?.status === 'waiting' && formatReason(before) === reason)
  )
    return [];
  const events = getEvents(t).filter(m => m.trusted && !m.bot);
  const pull = (t.pull ?? (t.issue.pull ? t.issue : undefined))?.url;
  const who = events.toSorted((a, b) => a.at.localeCompare(b.at)).at(-1)?.actor ?? t.issue.author;
  const say = (verb: string) => `\`${syntax ? syntax.format({ verb }) : `agi ${verb} ${run.subject.id}`}\``;
  const reply = syntax ? 'Reply' : 'Run';
  const native = syntax?.verbs && !syntax.verbs.includes('stop');
  const stop = !native ? say('stop') : label ? `remove the \`${label}\` label` : 'close the issue';
  const hint =
    run.waiting && 'why' in run.waiting
      ? `${reason}\n\n${native ? `To end the run, ${stop}.` : `${reply} ${stop} to end the run.`}`
      : run.waiting
        ? `Paused on an agentgraph problem, not this change. ${reply} ${say('answer')} to retry.`
        : `${reason}\n\n${reply} ${say('answer')} and your answer, or ${stop} to end the run.`;
  return [{ kind: 'comment' as const, body: formatUpdate(`@${who} ${hint}`, run, pull, studio) }];
}

const statusWords: Record<IssueStatus, string> = {
  working: 'Working on',
  'needs-review': 'Waiting for review at',
  'needs-answer': 'Waiting for an answer at',
  done: 'Done',
  stopped: 'Stopped at',
};

export const formatStatusHeader = (
  runs: Run[],
  pulled: boolean,
  steps: (run: Run) => string[],
  spend: (run: Run) => Parameters<typeof formatSpend>[0],
  links: { pull?: string; studio?: string } = {},
  router?: string
) => {
  const status = findIssueStatus(runs, pulled, router);
  if (!status) return '';
  const shown = sortWorkLast(runs, router).findLast(r => findRunStatus(r, runs, pulled) === status)!;
  const names = steps(shown);
  const at = names.indexOf(shown.step) + 1;
  const line =
    status === 'done'
      ? names.length > 1
        ? `${names.length} of ${names.length} steps done`
        : 'Done'
      : `${statusWords[status]} ${shown.step}${names.length > 1 && at > 0 ? `, step ${at} of ${names.length}` : ''}`;
  const rows = sortWorkLast(runs).map(r =>
    [
      r.workflow,
      r.step,
      r.status,
      `${formatSpend(spend(r))}${r.costNote ? ` ${r.costNote}` : ''}`,
      (r.checkout && links.pull) ?? '',
      links.studio ? `[${r.id}](${makeStudioRunUrl(links.studio, r.id)})` : r.id,
    ].join(' | ')
  );
  return [
    `> ${links.studio ? `[※](${makeStudioRunUrl(links.studio, shown.id)})` : '※'} ${line}`,
    '<details><summary>Runs</summary>',
    [
      '| Workflow | Step | State | Cost | Pull request | Studio |',
      '| --- | --- | --- | --- | --- | --- |',
      ...rows.map(r => `| ${r} |`),
    ].join('\n'),
    '</details>',
  ].join('\n\n');
};

const secrets = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:gh[pousr]_|github_pat_)\w{20,}/g,
  /\bsk-[\w-]{16,}/g,
  /\bxox[abp]-[\w-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bnpm_\w{30,}/g,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g,
  /\b(bearer\s+)[\w.~+/-]{12,}=*/gi,
  /\b(\w*(?:key|token|secret|password)\w*["']?\s*[=:]\s*["']?)[^\s"']{12,}/gi,
];

export const formatRedactedText = (text: string, hidden: readonly string[] = []) => {
  const known = hidden.filter(Boolean).flatMap(value => [value, JSON.stringify(value).slice(1, -1)]);
  const cleaned = known.reduce((value, secret) => value.replaceAll(secret, '[redacted]'), text);
  return secrets.reduce(
    (value, pattern) => value.replace(pattern, (_, keep) => `${typeof keep === 'string' ? keep : ''}[redacted]`),
    cleaned
  );
};

const clip = (text: string, max: number) => {
  const one = formatRedactedText(text).replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max / 2)} ... ${one.slice(-max / 2)}`;
};

const checked = (e: CheckEntry) => {
  const on = e.item ? ` on ${clip(e.item.split('\n')[0]!, 120)}` : '';
  return `${e.at} ${e.step}, check ${e.check.check}${on}: ${e.check.pass ? 'pass' : `FAIL ${clip(e.check.findings ?? '', 400)}`}`;
};

const entry = (t: Trace): string | undefined => {
  if ('prompt' in t) return `prompt: ${clip(t.prompt.prompt, 1500)}`;
  if ('session' in t) return `session ended ${t.session.ended}, ${formatSpend(t.session)}`;
  if ('applied' in t) {
    const { proposal: p, ok, reason } = t.applied;
    if (p.kind === 'react') return;
    const { kind: _kind, ...fields } = p;
    return `applied ${p.kind} ${ok ? 'ok' : `refused: ${reason}`}: ${clip(JSON.stringify(fields), 200)}`;
  }
  if ('outcome' in t) {
    const o = t.outcome;
    const why =
      o.kind === 'failed'
        ? formatFailedTryFeedback(o)
        : 'why' in o
          ? o.why
          : 'question' in o
            ? o.question
            : 'text' in o
              ? o.text
              : formatReportedText(o.reported);
    return `outcome ${o.kind}${why ? `: ${clip(why, 300)}` : ''} -> ${t.run.step} ${t.run.status}`;
  }
  if (!('sessionEvent' in t)) return;
  const e = t.sessionEvent;
  if (e.type === 'text' || e.type === 'thinking') return `${e.type}: ${clip(e.text, 600)}`;
  if (e.type !== 'tool') return;
  const how = e.denied ? 'denied' : e.exit !== undefined ? `exit ${e.exit}` : e.ok === false ? 'failed' : 'ok';
  return `tool ${e.name} ${clip(JSON.stringify(e.input ?? {}), 200)} ${how}${e.output ? `: ${clip(e.output, 300)}` : ''}`;
};

const shorten = (entries: string[], max = 8000) => {
  if (entries.join('\n').length <= max) return entries;
  const fit = (list: string[]) => {
    let room = max / 2;
    return list.findIndex(e => (room -= e.length + 1) < 0);
  };
  const head = fit(entries);
  const tail = entries.length - fit([...entries].reverse());
  const cut = entries.slice(head, tail).map(e => /^\d+ (tool \S+|\w+)/.exec(e)?.[1] ?? '');
  const tally = [...new Set(cut)].map(k => `${k} ${cut.filter(c => c === k).length}`).join(', ');
  return [...entries.slice(0, head), `... ${cut.length} entries cut: ${tally}`, ...entries.slice(tail)];
};

export function transcript(
  subject: Subject | undefined,
  runs: { run: Run; lines: Trace[]; checks: CheckEntry[]; spend: Parameters<typeof formatSpend>[0] }[],
  budget = 60_000
): string {
  const agents = new Map<string, string>();
  const rendered = runs.map(({ run, lines, checks, spend }) => {
    const sections = [{ head: '', entries: [] as string[] }];
    lines.forEach((t, n) => {
      if ('prompt' in t) {
        const p = t.prompt;
        agents.set(p.agent, `### ${p.agent} (${p.harness}${p.model ? `, ${p.model}` : ''})\n\n${clip(p.system, 2000)}`);
        const on = t.item ? ` on ${clip(t.item.split('\n')[0]!, 120)}` : '';
        sections.push({ head: `### ${t.step}, ${p.agent}, ${p.resume ? 'resumed' : 'fresh'}${on}`, entries: [] });
      }
      const line = entry(t);
      if (line) sections.at(-1)!.entries.push(`${n + 1} ${line}`);
    });
    if (checks.length > 0) sections.push({ head: '### Checks', entries: checks.map(checked) });
    const head = `## Run ${run.id} (${run.workflow}, ${run.status}, ${formatSpend(spend)})`;
    const ends = sections.flatMap(s => s.entries.filter(e => /^\d+ (session|outcome)/.test(e)));
    return {
      full: [head, ...sections.flatMap(s => [s.head, shorten(s.entries).join('\n')].filter(Boolean))].join('\n\n'),
      short: [head, 'Shortened to fit: how sessions ended and the outcomes.', ends.join('\n')].join('\n\n'),
    };
  });
  const top = [
    `# Traces of #${subject?.id}`,
    "Runs on this issue, oldest first. Each entry starts with its line in that run's trace.",
    ...(agents.size > 0 ? [`## Agents\n\n${[...agents.values()].join('\n\n')}`] : []),
  ];
  const parts = rendered.map(r => r.full);
  const size = () => [...top, ...parts].join('\n\n').length;
  for (let i = 0; i < parts.length - 1 && size() > budget; i++) parts[i] = rendered[i]!.short;
  const text = [...top, ...parts].join('\n\n');
  return text.length <= budget
    ? text
    : `${text.slice(0, budget / 4)}\n\n... cut to ${budget} characters, the newest kept\n\n${text.slice((-budget * 3) / 4)}`;
}

export const formatSqueezed = (text: string, max = 1500) =>
  text.length <= max ? text.trim() : `${text.slice(0, max / 2).trim()}\n...\n${text.slice(-max / 2).trim()}`;
