import { Data, Effect, Schema, Struct, type Types } from 'effect';
import { CommandLimits, Flag, ResourceUsage } from './exec.ts';
import { PositiveInt } from './event.ts';
import { OptionalText } from './proposal.ts';
import { CheckMode, ResultType } from './result.ts';

export const Positive = Schema.Finite.check(Schema.isGreaterThan(0));

export const Strings = Schema.mutable(Schema.Array(Schema.String));

export const Agent = Schema.Struct({
  harness: Schema.String.pipe(Schema.withDecodingDefaultType(Effect.succeed(''))),
  model: Schema.optionalKey(Schema.String),
  tools: Strings.pipe(Schema.withDecodingDefaultType(Effect.succeed([]))),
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

export const NewsCursor = Schema.Struct({ at: Schema.String, base: OptionalText });

export type NewsCursor = Types.Mutable<typeof NewsCursor.Type>;

export const SavedSession = Schema.Struct({
  id: Schema.String,
  home: Schema.String,
  harness: Schema.optionalKey(Schema.String),
  same: Schema.optionalKey(Schema.Literal(true)),
  newsCursor: Schema.optionalKey(NewsCursor),
});

export const SessionSpec = Schema.Struct({
  mcp: Schema.optionalKey(
    Schema.Struct({ url: Schema.String, host: Schema.String, secret: Schema.String, tools: Strings })
  ),
  harness: Schema.String,
  model: OptionalText,
  system: Schema.String,
  prompt: Schema.String,
  dir: Schema.String,
  base: OptionalText,
  tools: Strings,
  readonly: Flag,
  read: Schema.optionalKey(Strings),
  input: OptionalText,
  output: OptionalText,
  agent: Schema.String,
  check: OptionalText,
  returns: Check.fields.returns,
  minutes: Schema.Number,
  resume: Schema.optionalKey(SavedSession),
  fork: Flag,
  limits: Schema.optionalKey(CommandLimits),
});

export type SessionSpec = Types.Mutable<typeof SessionSpec.Type>;

export const SessionEnd = Schema.Struct({
  type: Schema.Literal('end'),
  final: Schema.String,
  ended: Schema.Literals(['stop', 'cap', 'error']),
  exit: Schema.Number,
  provider: OptionalText,
  used: ResourceUsage,
});

export const SessionEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('start'),
    session: Schema.String,
    harness: OptionalText,
    provider: OptionalText,
    model: Schema.String,
    home: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal('text'), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal('thinking'), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal('tool'),
    id: Schema.String,
    name: Schema.String,
    input: Schema.Unknown,
    output: OptionalText,
    ok: Schema.optionalKey(Schema.Boolean),
    exit: Schema.optionalKey(Schema.Number),
    denied: Flag,
    ms: Schema.optionalKey(Schema.Number),
  }),
  // UNEXPECTED: `input` counts every input token, cache reads and writes among them.
  Schema.Struct({
    type: Schema.Literal('usage'),
    input: Schema.Number,
    output: Schema.Number,
    cacheRead: Schema.optionalKey(Schema.Number),
    cacheWrite: Schema.optionalKey(Schema.Number),
    usd: Schema.optionalKey(Schema.Number),
    unpriced: OptionalText,
    model: OptionalText,
  }),
  SessionEnd,
]);

export type SessionEvent = typeof SessionEvent.Type;

export const StopReason = Schema.Literals(['timeout', 'stalled', 'budget', 'provider', 'login', 'human', 'sandbox']);
export const loginRejected = 'the model provider rejected the key or login. Fix it, then start a new run.';

export class SessionStop extends Data.TaggedError('SessionStop')<{
  reason: typeof StopReason.Type;
  detail?: string;
}> {}

const Limits = Schema.Struct({
  ...CommandLimits.fields,
  minutes: Positive.pipe(Schema.withDecodingDefaultType(Effect.succeed(30))),
  parallel: PositiveInt.pipe(Schema.withDecodingDefaultType(Effect.succeed(2))),
  sessions: PositiveInt.pipe(Schema.withDecodingDefaultType(Effect.succeed(2))),
});

export const GraphSettings = Schema.Struct({
  plugins: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  setup: Schema.optionalKey(Schema.String),
  toolchain: Schema.optionalKey(Schema.String),
  image: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9][\w./:@-]*$/))),
  network: Schema.optionalKey(Schema.Literals(['egress', 'models'])),
  stacks: Schema.optionalKey(Schema.Boolean),
  commands: Schema.optionalKey(CommandSettings),
  limits: Limits.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});

export const GraphDefinition = Schema.Struct({
  hash: Schema.NonEmptyString,
  files: Schema.Record(Schema.String, Schema.Struct({ text: Schema.String, executable: Schema.Boolean })),
  harness: OptionalText,
  defaultHarness: OptionalText,
});

export const SkillFile = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  uses: Schema.optionalKey(Strings),
});
