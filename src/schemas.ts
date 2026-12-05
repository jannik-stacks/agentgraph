import { Effect, Schema, Struct } from 'effect';
import { PositiveInt } from './event.ts';
import { ProposalKind } from './proposal.ts';
import { CheckMode, ResultType } from './result.ts';

export const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Positive = Schema.Finite.check(Schema.isGreaterThan(0));

export const Strings = Schema.mutable(Schema.Array(Schema.String));

export const Agent = Schema.Struct({
  harness: Schema.String.pipe(Schema.withDecodingDefaultType(Effect.succeed(''))),
  model: Schema.optionalKey(Schema.String),
  tools: Strings.pipe(Schema.withDecodingDefaultType(Effect.succeed([]))),
  returns: Schema.mutable(Schema.Array(ProposalKind)).pipe(Schema.withDecodingDefaultType(Effect.succeed(['comment']))),
  reads: Schema.optionalKey(Schema.Literal('traces')),
  session: Schema.optionalKey(Schema.Literals(['fresh', 'same'])),
});

export type Agent = typeof Agent.Type;

const ResultRoot = Schema.Struct({
  ...Struct.pick(ResultType.fields, ['properties', 'required']),
  type: Schema.optionalKey(Schema.Literal('object')),
});

export const Check = Schema.Struct({
  mode: CheckMode,
  returns: Schema.optionalKey(ResultRoot),
  pass: Schema.optionalKey(ResultRoot),
  reads: Schema.optionalKey(Schema.Literal('traces')),
  each: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
  run: Schema.optionalKey(Schema.String),
  agent: Schema.optionalKey(Schema.String),
  max: Schema.optionalKey(PositiveInt),
});

export type Check = typeof Check.Type;

export const CommandSettings = Schema.Record(
  Schema.String,
  Schema.Union([Schema.Boolean, Schema.Array(Schema.String)])
);
