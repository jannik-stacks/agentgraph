import { Schema, Struct, type Types } from 'effect';
import { type AgentProposal, FieldProposal, OptionalText, Proposal } from './proposal.ts';

export const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

export const labelPrefix = 'agent:';

export const findLabelRefusal = (
  p: { readonly kind: string; readonly add?: readonly string[]; readonly remove?: readonly string[] },
  marks: readonly string[]
) => {
  const human =
    p.kind === 'label'
      ? [...(p.add ?? []), ...(p.remove ?? [])].filter(l => marks.includes(l) || l.startsWith(labelPrefix))
      : [];
  return human.length > 0 ? `only a human adds or removes ${human.join(', ')}` : undefined;
};

export const findMergeRefusal = (
  p: Proposal | AgentProposal,
  own: string | undefined,
  merges: Record<number, string | undefined>
) =>
  p.kind === 'merge' && (!own || merges[p.number] !== own)
    ? `merge #${p.number} is not from this run's branch ${own ?? '(none)'}`
    : undefined;

export const Subject = Schema.Struct({ plugin: Schema.String, id: Schema.String });
export type Subject = typeof Subject.Type;
export const isSameSubject = ({ subject: a }: { subject: Subject }, { subject: b }: { subject: Subject }) =>
  a.plugin === b.plugin && a.id === b.id;
export const makeSubject = ({ plugin }: Pick<Subject, 'plugin'>, n: number): Subject => ({ plugin, id: String(n) });
export const readIssueNumber = (subject: Subject) => Number(subject.id);
export const isRunOn = (run: { subject?: Subject }, n?: number) =>
  n === undefined || (run.subject !== undefined && readIssueNumber(run.subject) === n);

export const Move = Schema.Literals(['answer', 'back', 'pass', 'stop', 'none']);
export type Move = typeof Move.Type;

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
  path: OptionalText,
  line: Schema.optionalKey(PositiveInt),
  under: OptionalText,
});
export type Comment = Types.Mutable<typeof Comment.Type>;

export const EventCall = Schema.Struct({
  verb: Schema.String,
  workflow: OptionalText,
  run: OptionalText,
  input: Schema.Record(Schema.String, Schema.String),
});
export type EventCall = typeof EventCall.Type;

export const Event = Schema.Struct({
  source: Schema.optionalKey(Schema.String),
  id: Schema.String,
  issue: PositiveInt,
  kind: Schema.Literals([
    'comment',
    'approved',
    'changes_requested',
    'review_requested',
    'merged',
    'closed',
    'reopened',
    'label',
    'unlabel',
    'field',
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
  field: Schema.optionalKey(FieldProposal.mapFields(Struct.omit(['kind']))),
  commit: Schema.optionalKey(Schema.Struct({ sha: Schema.String, title: Schema.String })),
  check: Schema.optionalKey(Schema.Struct({ name: Schema.String, conclusion: Schema.String })),
  call: Schema.optionalKey(EventCall),
});
export type Event = Types.Mutable<typeof Event.Type>;

export const VerbCall = Schema.Struct({
  ...EventCall.fields,
  id: Schema.String,
  at: Schema.String,
  issue: Schema.optionalKey(PositiveInt),
  source: Schema.Struct({ origin: Schema.String, actor: Schema.String, trusted: Schema.Boolean }),
  files: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type VerbCall = typeof VerbCall.Type;

export type Instruction = { kind: 'check'; checks: readonly string[]; workflow?: string; issue?: number } | VerbCall;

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

export const RunLink = Schema.Struct({
  run: Schema.String,
  step: Schema.String,
  session: OptionalText,
  operation: OptionalText,
});
export type RunLink = typeof RunLink.Type;

export const makeStudioRunUrl = (studio: string, run: string) =>
  `${studio.replace(/\/+$/, '')}/runs/${encodeURIComponent(run)}`;

export const findBranchPull = (issues: Issue[], branch: string | undefined) =>
  issues
    .filter((t): t is Issue & Required<Pick<Issue, 'pull'>> => branch !== undefined && t.pull?.branch === branch)
    .toSorted((a, b) => Number(b.state === 'open') - Number(a.state === 'open') || b.number - a.number)[0];

export const formatEventKey = (
  issue: number,
  m: { readonly id?: string; readonly comment?: { readonly id: string } }
) => `${issue}:${m.comment?.id || m.id}`;

export const ReplyPlace = Schema.Struct({ issue: PositiveInt, id: OptionalText, under: OptionalText });
type Replies = { readonly replyTo?: readonly (typeof ReplyPlace.Type)[] };

export const findAnswered = ({ replyTo = [] }: Replies, key?: string) =>
  replyTo.find(s => (key === undefined ? replyTo.length === 1 : formatEventKey(s.issue, s) === key));

export const findAnsweredKey = (run: Replies, key?: string) => {
  const a = findAnswered(run, key);
  return a && formatEventKey(a.issue, a);
};

export const pickCommentPlaces = (
  run: Replies & { readonly subject: Subject },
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
