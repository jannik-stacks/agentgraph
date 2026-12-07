import type { Event, Issue } from '../src/plugins/events.ts';
import type { Run, Trace } from '../src/record.ts';

export const findLoginProvider = (trace: Trace[], step: Run['step']) => {
  const outcome = trace.findLast(line => 'outcome' in line);
  if (
    !outcome ||
    !('outcome' in outcome) ||
    outcome.outcome.kind !== 'stop' ||
    outcome.failure !== 'login' ||
    outcome.step !== step
  )
    return undefined;
  const before = trace.slice(0, trace.lastIndexOf(outcome));
  const last = before.findLast(line => 'session' in line);
  if (!last || !('session' in last) || last.step !== step || last.session.ended !== 'login' || !last.key)
    return undefined;
  return before
    .flatMap(line =>
      'sessionEvent' in line &&
      line.key === last.key &&
      (line.sessionEvent.type === 'start' || line.sessionEvent.type === 'end') &&
      line.sessionEvent.provider
        ? [line.sessionEvent.provider]
        : []
    )
    .at(-1);
};

export const formatIssueList = (issues: readonly Issue[]) =>
  issues
    .map(
      t =>
        `#${t.number} ${t.state} ${t.title}${t.labels.length ? ` [${t.labels.join(', ')}]` : ''}${t.pull ? ` (${t.pull.branch} into ${t.pull.base})` : ''}`
    )
    .join('\n');

export const formatIssueTimeline = (t: Issue & { events: readonly Event[] }, diff: string) =>
  [
    `#${t.number} ${t.state} ${t.title} by ${t.author}${t.labels.length ? ` [${t.labels.join(', ')}]` : ''}\n\n${t.body}\n`,
    ...t.events.map(m => {
      const on = m.comment?.path ? ` on ${m.comment.path}${m.comment.line ? `:${m.comment.line}` : ''}` : '';
      const body = m.comment?.body ? `\n${m.comment.body}\n` : '';
      const when = m.comment?.edited ? `${m.at}, edited ${m.comment.edited}` : m.at;
      return `${when} ${m.actor} ${m.kind}${m.label ? ` ${m.label}` : ''}${on}${body}`;
    }),
    ...(t.pull ? [`\n${t.pull.branch} into ${t.pull.base} at ${t.pull.head}\n\n${diff}`] : []),
  ].join('\n');
