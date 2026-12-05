import { Schema, Struct } from 'effect';

export const OptionalText = Schema.optionalKey(Schema.String);
const Names = Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)));

export const CommentId = Schema.String.check(Schema.isPattern(/^[\w-]+([.:][\w-]+)*$/));

const Comment = Schema.Struct({
  kind: Schema.Literal('comment'),
  body: Schema.String,
  under: Schema.optionalKey(CommentId),
});
const React = Schema.Struct({
  kind: Schema.Literal('react'),
  comment: OptionalText,
  review: Schema.optionalKey(Schema.Boolean),
});
const Label = Schema.Struct({ kind: Schema.Literal('label'), add: Names, remove: Names });
export const FieldProposal = Schema.Struct({
  kind: Schema.Literal('field'),
  project: Schema.String,
  field: Schema.String,
  value: Schema.NullOr(Schema.String),
});
const Push = Schema.Struct({
  kind: Schema.Literal('push'),
  branch: Schema.String,
  message: Schema.String,
  onto: OptionalText,
  merge: Schema.optionalKey(Schema.Literal(true)),
});
const Rebase = Schema.Struct({
  kind: Schema.Literal('rebase'),
  branch: Schema.String,
  from: Schema.String,
  onto: Schema.String,
  head: OptionalText,
});
const PullRequest = Schema.Struct({
  kind: Schema.Literal('pull_request'),
  branch: Schema.String,
  base: Schema.String,
  title: Schema.String,
  body: Schema.String,
});
const Merge = Schema.Struct({ kind: Schema.Literal('merge'), number: Schema.Int, head: Schema.String });
const Filed = Schema.Struct({
  kind: Schema.Literal('issue'),
  milestone: OptionalText,
  title: Schema.String,
  body: Schema.String,
  parent: Schema.optionalKey(Schema.Int),
  labels: Names,
});
const Ask = Schema.Struct({ kind: Schema.Literal('ask'), question: Schema.String });
const Stuck = Schema.Struct({ kind: Schema.Literal('ask'), runner: Schema.String });
const Back = Schema.Struct({ kind: Schema.Literal('back'), why: Schema.String });
const Run = Schema.Struct({
  kind: Schema.Literal('run'),
  workflow: Schema.String,
  issue: Schema.Int,
  step: OptionalText,
});
const Tell = Schema.Struct({
  kind: Schema.Literal('tell'),
  issue: Schema.Int,
  verb: Schema.String,
  workflow: OptionalText,
  input: Schema.Record(Schema.String, Schema.String),
});

export const Proposal = Schema.Union([
  Comment,
  React,
  Label,
  FieldProposal,
  Push,
  Rebase,
  PullRequest,
  Merge,
  Filed,
  Ask,
  Back,
  Run,
  Tell,
]);
export type Proposal = typeof Proposal.Type;

const { kind, title, body } = Filed.fields;
const Part = Schema.Struct({
  kind,
  relation: Schema.Literal('part'),
  title,
  body,
  size: Schema.Literals(['XS', 'S', 'M', 'L', 'XL']),
  stacks_on: Schema.optionalKey(Schema.Int),
  depends_on: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.Int))),
});
const Found = Schema.Struct({
  kind,
  relation: Schema.Literals(['follow-up', 'graph']),
  title,
  body,
  under: Schema.optionalKey(CommentId),
});
export const IssueProposal = Schema.Union([Part, Found]);
export type IssueProposal = typeof IssueProposal.Type;

export const AgentProposal = Schema.Union([
  Comment,
  Label,
  Push.mapFields(Struct.omit(['onto', 'merge'])),
  PullRequest,
  Merge,
  Part,
  Found,
  Ask,
  Stuck,
  Back,
  Run,
  Tell,
]);
export type AgentProposal = typeof AgentProposal.Type;

export const Drafted = Schema.Union([AgentProposal, Proposal]);
export type Drafted = typeof Drafted.Type;

export const ProposalKind = Schema.Literals([...new Set(AgentProposal.members.map(m => m.fields.kind.literal))]);
