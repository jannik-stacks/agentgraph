import { Schema, type Types } from 'effect';
import { Draft, OptionalText } from './proposal.ts';

export const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
export const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const labelPrefix = 'agent:';

export const Subject = Schema.Struct({ plugin: Schema.String, id: Schema.String });
export type Subject = typeof Subject.Type;
export const isSameSubject = ({ subject: a }: { subject: Subject }, { subject: b }: { subject: Subject }) =>
  a.plugin === b.plugin && a.id === b.id;
export const makeSubject = ({ plugin }: Pick<Subject, 'plugin'>, n: number): Subject => ({ plugin, id: String(n) });
export const readIssueNumber = (subject: Subject) => Number(subject.id);
export const isRunOn = (run: { subject?: Subject }, subject?: Subject) =>
  subject === undefined || (run.subject !== undefined && isSameSubject({ subject: run.subject }, { subject }));

export const Move = Schema.Literals(['answer', 'back', 'pass', 'stop', 'none']);
export type Move = typeof Move.Type;

export const EventCall = Schema.Struct({
  verb: Schema.String,
  workflow: OptionalText,
  run: OptionalText,
  input: Schema.Record(Schema.String, Schema.String),
});
export type EventCall = typeof EventCall.Type;

export const VerbCall = Schema.Struct({
  ...EventCall.fields,
  id: Schema.String,
  at: Schema.String,
  issue: Schema.optionalKey(PositiveInt),
  on: Schema.optionalKey(PositiveInt),
  source: Schema.Struct({ origin: Schema.String, actor: Schema.String, trusted: Schema.Boolean }),
  files: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type VerbCall = typeof VerbCall.Type;

export type Instruction = { kind: 'check'; checks: readonly string[]; workflow?: string; issue?: number } | VerbCall;

export const Applied = Schema.Struct({
  operation: OptionalText,
  issue: Schema.optionalKey(Schema.Number),
  proposal: Draft,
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

export const formatEventKey = (issue: number, id?: string) => `${issue}:${id}`;

export const ReplyPlace = Schema.Struct({ issue: PositiveInt, id: OptionalText });
