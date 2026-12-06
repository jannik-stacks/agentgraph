import { Schema } from 'effect';

export const OptionalText = Schema.optionalKey(Schema.String);
export const Draft = Schema.StructWithRest(Schema.Struct({ kind: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);

export const CommentId = Schema.String.check(Schema.isPattern(/^[\w-]+([.:][\w-]+)*$/));

export const Push = Schema.Struct({
  kind: Schema.Literal('push'),
  branch: Schema.String,
  message: Schema.String,
  onto: OptionalText,
  merge: Schema.optionalKey(Schema.Literal(true)),
});
export const Rebase = Schema.Struct({
  kind: Schema.Literal('rebase'),
  branch: Schema.String,
  from: Schema.String,
  onto: Schema.String,
  head: OptionalText,
});
const Ask = Schema.Struct({ kind: Schema.Literal('ask'), question: Schema.String });
export const Stuck = Schema.Struct({ kind: Schema.Literal('ask'), runner: Schema.String });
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

export const Control = Schema.Union([Ask, Back, Run, Tell]);
export const EngineProposal = Schema.Union([Stuck, Control, Push]);
