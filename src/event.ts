import { Schema, Struct, type Types } from 'effect';
import { OptionalText, Proposal } from './proposal.ts';

export const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

export const issueStatuses = ['working', 'needs-review', 'needs-answer', 'done', 'stopped'] as const;
export type IssueStatus = (typeof issueStatuses)[number];

export const labelPrefix = 'agent:';
export const limitLabels = { 'usd-per-run': 'usdPerRun', minutes: 'minutes' } as const;

export const Heard = Schema.Literals(['answer', 'back', 'pass', 'stop', 'none']);
export type Heard = typeof Heard.Type;

export const HeardVerdict = Schema.Struct({ does: Heard, why: OptionalText, usd: Schema.optionalKey(Schema.Finite) });

export const HeardKinds = Schema.Struct({
  comment: Schema.optionalKey(Heard),
  approved: Schema.optionalKey(Heard),
  changes_requested: Schema.optionalKey(Heard),
  merged: Schema.optionalKey(Heard),
});
export const heardKinds = Struct.keys(HeardKinds.fields);

export const Issue = Schema.Struct({
  number: PositiveInt,
  title: Schema.String,
  body: Schema.String,
  state: Schema.Literals(['open', 'closed', 'merged']),
  labels: Schema.mutable(Schema.Array(Schema.String)),
  milestone: OptionalText,
  author: Schema.String,
  parent: Schema.optionalKey(PositiveInt),
  withheld: Schema.optionalKey(Schema.Literal(true)),
  stacksOn: Schema.optionalKey(PositiveInt),
  dependsOn: Schema.optionalKey(Schema.mutable(Schema.Array(PositiveInt))),
  pull: Schema.optionalKey(
    Schema.Struct({ branch: Schema.String, base: Schema.String, head: Schema.String, baseSha: OptionalText })
  ),
  url: Schema.String,
});
export type Issue = Types.Mutable<typeof Issue.Type>;

export const Comment = Schema.Struct({
  id: Schema.String,
  author: Schema.String,
  body: Schema.String,
  at: Schema.String,
  edited: OptionalText,
  agentRequest: Schema.optionalKey(Schema.Struct({ command: OptionalText, text: Schema.String })),
  path: OptionalText,
  line: Schema.optionalKey(PositiveInt),
  under: OptionalText,
});
export type Comment = Types.Mutable<typeof Comment.Type>;

export const parseAgentRequest = (said: string): NonNullable<Comment['agentRequest']> => {
  const command = /^:(\S+)/.exec(said)?.[1];
  const text = said.slice(command === undefined ? 0 : command.length + 1).replace(/^[\s,:]+/, '');
  return { ...(command && { command }), text: text.trim() };
};

export const findRequest = (body: string, marks: readonly string[] = ['/agent', '@agent']): Comment['agentRequest'] => {
  const mark = new RegExp(`(?<![\\w./-])(?:${marks.map(RegExp.escape).join('|')})(?![\\w/-])`, 'i');
  let fenced = false;
  let offset = 0;
  for (const line of body.split('\n')) {
    const start = offset;
    offset += line.length + 1;
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced || /^\s*>/.test(line)) continue;
    const found = mark.exec(line);
    if (!found) continue;
    const { command, text } = parseAgentRequest(body.slice(start + found.index + found[0].length));
    const before = body.slice(0, start + found.index).trimEnd();
    return { ...(command && { command }), text: `${before} ${text}`.trim().replace(/^:+/, '') };
  }
  return undefined;
};

export const Event = Schema.Struct({
  source: Schema.optionalKey(Schema.Literal('cli')),
  id: Schema.String,
  issue: PositiveInt,
  kind: Schema.Literals([
    'comment',
    'approved',
    'changes_requested',
    'review_requested',
    'merged',
    'closed',
    'label',
    'unlabel',
    'column',
    'commit',
    'check',
  ]),
  actor: Schema.String,
  bot: Schema.Boolean,
  trusted: Schema.Boolean,
  at: Schema.String,
  comment: Schema.optionalKey(Comment),
  review: Schema.optionalKey(Schema.Literal(true)),
  reviewer: OptionalText,
  label: OptionalText,
  column: Schema.optionalKey(Schema.Struct({ project: Schema.String, name: Schema.String })),
  commit: Schema.optionalKey(Schema.Struct({ sha: Schema.String, title: Schema.String })),
  check: Schema.optionalKey(Schema.Struct({ name: Schema.String, conclusion: Schema.String })),
});
export type Event = Types.Mutable<typeof Event.Type>;

export const Applied = Schema.Struct({
  operation: OptionalText,
  issue: Schema.optionalKey(Schema.Number),
  proposal: Proposal,
  ok: Schema.Boolean,
  url: OptionalText,
  held: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  id: OptionalText,
  reason: OptionalText,
  moved: Schema.optionalKey(Schema.Literal(true)),
  at: OptionalText,
});
export type Applied = Types.Mutable<typeof Applied.Type>;

export type RunLink = { run: string; step: string; session?: string; operation?: string };

export const makeStudioRunUrl = (studio: string, run: string) =>
  `${studio.replace(/\/+$/, '')}/runs/${encodeURIComponent(run)}`;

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
