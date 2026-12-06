import { Schema } from 'effect';
import { Event } from '../event.ts';
import { CommentId, Control, OptionalText, Push, Rebase, Stuck } from '../proposal.ts';

const Names = Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String)));

const Comment = Schema.Struct({
  kind: Schema.Literal('comment'),
  body: Schema.String,
  under: Schema.optionalKey(CommentId),
});
export const Refuse = Schema.Struct({
  kind: Schema.Literal('refuse'),
  why: Schema.String,
  under: Schema.optionalKey(CommentId),
});
const React = Schema.Struct({
  kind: Schema.Literal('react'),
  comment: OptionalText,
  review: Schema.optionalKey(Schema.Boolean),
});
const Label = Schema.Struct({ kind: Schema.Literal('label'), add: Names, remove: Names });
export const FieldProposal = Schema.Struct({ kind: Schema.Literal('field'), ...Event.fields.field.schema.fields });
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
  ...Control.members,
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

export const Drafted = Schema.Union([IssueProposal, Stuck, Proposal]);
export type Drafted = typeof Drafted.Type;

export const ProposalKind = Schema.Literals([...new Set(Proposal.members.map(m => m.fields.kind.literal))]);
export type ProposalKind = typeof ProposalKind.Type;

export const readToolKind = (tool: string) => {
  const name = tool.slice(tool.lastIndexOf('.') + 1);
  const kind = name === 'openPr' ? 'pull_request' : name === 'start' ? 'run' : name;
  return Schema.is(ProposalKind)(kind) ? [kind] : [];
};
