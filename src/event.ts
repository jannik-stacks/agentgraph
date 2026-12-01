import { Schema, type Types } from 'effect';
import { OptionalText, Proposal } from './proposal.ts';

export const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

export const issueStatuses = ['working', 'needs-review', 'needs-answer', 'done', 'stopped'] as const;
export type IssueStatus = (typeof issueStatuses)[number];

export const labelPrefix = 'agent:';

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
  input: Schema.Record(Schema.String, Schema.String),
});
export type EventCall = typeof EventCall.Type;

export const Event = Schema.Struct({
  source: Schema.optionalKey(Schema.Literals(['cli', 'run'])),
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
    'column',
    'commit',
    'check',
    'trigger',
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
  call: Schema.optionalKey(EventCall),
  trigger: Schema.optionalKey(Schema.Struct({ workflow: Schema.String, key: Schema.String })),
  plugin: OptionalText,
});
export type Event = Types.Mutable<typeof Event.Type>;

export const VerbCall = Schema.Struct({
  ...EventCall.fields,
  id: Schema.String,
  at: Schema.String,
  issue: Schema.optionalKey(PositiveInt),
  run: OptionalText,
  source: Schema.Struct({ origin: Schema.Literals(['cli', 'run']), actor: Schema.String, trusted: Schema.Boolean }),
  files: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type VerbCall = typeof VerbCall.Type;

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

export const isBotLogin = (login: string) => login.endsWith('[bot]');

export const findBranchPull = (issues: Issue[], branch: string | undefined) =>
  issues
    .filter((t): t is Issue & Required<Pick<Issue, 'pull'>> => branch !== undefined && t.pull?.branch === branch)
    .toSorted((a, b) => Number(b.state === 'open') - Number(a.state === 'open') || b.number - a.number)[0];

const TriggerMatch = Schema.Struct({
  kinds: Schema.Array(Schema.String),
  equal: Schema.Record(Schema.String, Schema.String),
  within: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  call: Schema.Struct({ verb: Schema.String, input: Schema.Record(Schema.String, Schema.String) }),
});

const TriggerColumns = Schema.Struct({ when: Schema.String, from: Schema.String });

export const TriggerData = Schema.Struct({
  match: Schema.optionalKey(Schema.Array(TriggerMatch)),
  columns: Schema.optionalKey(TriggerColumns),
});
