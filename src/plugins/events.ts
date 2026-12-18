import { Schema, type Types } from 'effect';
import { PositiveInt, NonNegativeInt, EventCall } from '../event.ts';
import { OptionalText } from '../proposal.ts';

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

export const Event = Schema.Struct({
  source: Schema.optionalKey(Schema.String),
  id: Schema.String,
  issue: NonNegativeInt,
  on: Schema.optionalKey(PositiveInt),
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
  field: Schema.optionalKey(
    Schema.Struct({ project: Schema.String, field: Schema.String, value: Schema.NullOr(Schema.String) })
  ),
  commit: Schema.optionalKey(Schema.Struct({ sha: Schema.String, title: Schema.String })),
  check: Schema.optionalKey(Schema.Struct({ name: Schema.String, conclusion: Schema.String })),
  call: Schema.optionalKey(EventCall),
});
export type Event = Types.Mutable<typeof Event.Type>;

export const isAddable = (t: Issue, relation: string, source: number) =>
  !t.pull &&
  t.labels.includes(relation) &&
  (relation === 'graph' || t.body.trimEnd().endsWith(`Found while working on #${source}`));

export const findBranchPull = (issues: Issue[], branch: string | undefined) =>
  issues
    .filter((t): t is Issue & Required<Pick<Issue, 'pull'>> => branch !== undefined && t.pull?.branch === branch)
    .toSorted((a, b) => Number(b.state === 'open') - Number(a.state === 'open') || b.number - a.number)[0];
