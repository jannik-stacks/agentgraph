import { Schema, Struct, type Types } from 'effect';
import { Applied, NonNegativeInt, PositiveInt, ReplyPlace, VerbCall, Subject } from './event.ts';
import { Event } from './plugins/events.ts';
import { JsonValue } from './meta.ts';
import { Control, Draft, OptionalText, Push } from './proposal.ts';
import {
  GraphDefinition,
  Positive,
  SavedSession,
  SessionEnd,
  SessionEvent,
  SessionSpec,
  StopReason,
  Strings,
} from './schemas.ts';
import { Flag, ResourceUsage } from './exec.ts';
import { CheckResult } from './result.ts';

const Waiting = Schema.optionalKey(
  Schema.Union([
    Schema.Struct({ on: Schema.Literal('run'), id: Schema.String }),
    Schema.Struct({ on: Schema.Literal('engine') }),
    Schema.Struct({ why: Schema.String }),
  ])
);

export const Outcome = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('pass'),
    answered: Flag,
    reported: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  Schema.Struct({
    kind: Schema.Literal('failed'),
    checks: Schema.mutable(Schema.Array(CheckResult)),
    proposals: Schema.mutable(Schema.Array(Applied)),
    problems: Strings,
  }),
  Schema.Struct({ kind: Schema.Literal('back'), why: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('ask'), question: Schema.String, waiting: Waiting }),
  Schema.Struct({ kind: Schema.Literal('answer'), text: Schema.String, retried: Flag }),
  Schema.Struct({ kind: Schema.Literal('stop'), why: Schema.String, restarted: Flag }),
]);
export type Outcome = typeof Outcome.Type;

const RunCheckout = Schema.Struct({ branch: OptionalText, base: Schema.String });
export const PushReceipt = RunCheckout.mapFields(f => ({ ...f, published: OptionalText, ok: Schema.Boolean }));

export const Checkpoint = Schema.Struct({
  subject: Subject,
  id: Schema.String,
  workflow: Schema.String,
  step: Schema.String,
  status: Schema.Literals(['running', 'waiting', 'done', 'stopped']),
  tries: NonNegativeInt,
  rounds: Schema.Record(Schema.String, NonNegativeInt),
  waiting: Waiting,
  restarted: Flag,
  retried: Flag,
  replyTo: Schema.optionalKey(Schema.mutable(Schema.Array(ReplyPlace))),
  pendingReplies: Schema.optionalKey(
    Schema.mutable(Schema.Array(ReplyPlace.mapFields(fields => ({ ...fields, answered: Flag }))))
  ),
  stackBase: Schema.optionalKey(
    Schema.Struct({
      pull: PositiveInt,
      branch: Schema.String,
      sha: Schema.String,
      from: OptionalText,
      tip: OptionalText,
    })
  ),
  onto: Schema.optionalKey(Schema.Struct({ sha: Schema.String, merge: Flag })),
  moved: Schema.optionalKey(Schema.Struct({ from: Schema.String, onto: Schema.String, head: OptionalText })),
  graph: OptionalText,
  graphTree: OptionalText,
  blocked: Schema.optionalKey(
    Schema.Struct({ base: Schema.String, head: Schema.String, graph: Schema.String, retry: Flag })
  ),
  parent: OptionalText,
  checkout: Schema.optionalKey(RunCheckout),
  startCommit: OptionalText,
  pendingChecks: Schema.optionalKey(Strings),
  pendingCalls: Flag,
  pendingStatus: Flag,
  started: Schema.String,
  ended: OptionalText,
});

export const RunMetadata = Schema.Record(
  Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]{0,63}$/)),
  Schema.Struct({
    label: Schema.String.check(Schema.isPattern(/^\P{Cc}{1,128}$/u)),
    value: Schema.String.check(Schema.isPattern(/^\P{Cc}{1,512}$/u)),
    url: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^https?:\/\/[^\s\\]{1,2040}$/))),
  })
);

const RunFields = {
  opener: OptionalText,
  workspace: Schema.optionalKey(Schema.Struct({ owner: Schema.String, dir: Schema.String })),
  metadata: Schema.optionalKey(Schema.Record(Schema.String, RunMetadata)),
  checkRequest: Schema.optionalKey(
    Schema.Struct({ after: NonNegativeInt, definition: Schema.optionalKey(GraphDefinition) })
  ),
  definition: Schema.optionalKey(GraphDefinition),
  ...Checkpoint.fields,
  title: OptionalText,
  body: OptionalText,
  sessions: Schema.Record(Schema.String, SavedSession),
  judges: Schema.optionalKey(Schema.Record(Schema.String, SavedSession)),
  feedback: OptionalText,
  attempt: OptionalText,
  passed: Schema.optionalKey(
    Schema.Struct({ answered: Flag, tree: Schema.String, head: OptionalText, base: Schema.String })
  ),
  reported: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  answers: Schema.optionalKey(
    Schema.mutable(
      Schema.Array(Schema.Struct({ question: Schema.String, answer: Schema.String, call: OptionalText, retried: Flag }))
    )
  ),
  reason: OptionalText,
  minutes: Schema.optionalKey(Positive),
  costNote: OptionalText,
  versions: Schema.optionalKey(
    Schema.Struct({
      engine: Schema.String,
      config: OptionalText,
      image: OptionalText,
      harnesses: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    })
  ),
  archived: OptionalText,
  pendingStarts: Schema.optionalKey(Strings),
  startKey: OptionalText,
  startHash: OptionalText,
  pendingStart: Flag,
};
export const Run = Schema.Struct({ ...RunFields, subject: Subject });
export type Run = Types.Mutable<typeof Run.Type>;

export const Verdict = Schema.Struct({
  run: Schema.String,
  subject: Schema.optional(Subject),
  at: Schema.String,
  pass: Schema.Boolean,
  empty: Schema.Boolean,
  findings: Schema.optional(Schema.String),
  items: NonNegativeInt,
  failed: NonNegativeInt,
});

export const RunRecord = Schema.Struct({ ...RunFields, subject: Schema.optionalKey(Subject) });
export type RunRecord = Types.Mutable<typeof RunRecord.Type>;

export const isOnSubject = <R extends Pick<RunRecord, 'subject'>>(run: R): run is R & Pick<Run, 'subject'> =>
  run.subject !== undefined;

const LineFields = { at: Schema.String, step: Schema.String };
export const Write = Schema.Struct({
  proposal: Draft,
  on: Schema.optionalKey(Schema.Struct({ issue: PositiveInt, under: Schema.optional(Schema.NullOr(Schema.String)) })),
  answers: OptionalText,
  operation: OptionalText,
});

export const Frozen = Schema.Struct({
  drafts: Schema.Array(Schema.Struct({ plugin: Schema.String, draft: Schema.Unknown })),
  world: Schema.Struct({ controls: Schema.Array(Control), pushes: Schema.Array(Push), plan: Schema.Array(Write) }),
});

export const Trace = Schema.Union([
  Schema.Struct({ ...LineFields, command: Schema.String }),
  Schema.Struct({
    ...LineFields,
    prompt: SessionSpec,
    key: OptionalText,
    item: OptionalText,
    aside: Schema.optionalKey(ReplyPlace.mapFields(f => ({ ...f, issue: Schema.optionalKey(f.issue) }))),
  }),
  Schema.Struct({ ...LineFields, sessionEvent: SessionEvent, key: OptionalText }),
  Schema.Struct({
    ...LineFields,
    key: OptionalText,
    session: Schema.Struct({
      id: OptionalText,
      resumed: Schema.Boolean,
      dropped: OptionalText,
      aside: Flag,
      ended: Schema.Union([SessionEnd.fields.ended, StopReason]),
      exit: Schema.optionalKey(Schema.Number),
      usd: Schema.Number,
      unpriced: OptionalText,
      used: ResourceUsage,
    }),
  }),
  Schema.Struct({
    ...LineFields,
    setup: Schema.Struct({ ms: Schema.Number, exit: Schema.Number, used: ResourceUsage }),
  }),
  Schema.Struct({ ...LineFields, cache: Schema.Struct({ files: Schema.Number }) }),
  Schema.Struct({
    ...LineFields,
    env: Schema.Struct({ key: Schema.String, mode: Schema.Literals(['deps', 'tree']), match: Schema.Boolean }),
  }),
  Schema.Struct({ ...LineFields, applied: Applied }),
  Schema.Struct({ ...LineFields, plugin: Schema.NonEmptyString, data: JsonValue }),
  Schema.Struct({
    ...LineFields,
    outcome: Outcome,
    run: Run.mapFields(Struct.pick(['step', 'status', 'tries', 'rounds', 'reason', 'waiting'])),
    failure: Schema.optionalKey(StopReason),
  }),
  Schema.Struct({
    ...LineFields,
    saved: Run.mapFields(Struct.map(Schema.optionalKey)),
    cleared: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.Literals(Struct.keys(Run.fields))))),
  }),
  Schema.Struct({ ...LineFields, event: Event }),
  Schema.Struct({ ...LineFields, call: VerbCall }),
  Schema.Struct({ ...LineFields, inputs: Schema.Struct({ since: Schema.String }) }),
  Schema.Struct({ ...LineFields, delivered: Schema.Struct({ events: Strings }) }),
  Schema.Struct({ ...LineFields, handled: Schema.Struct({ events: Strings, why: OptionalText }) }),
  Schema.Struct({ ...LineFields, tried: Schema.Struct({ events: Strings, why: Schema.String }) }),
]);
export type Trace = typeof Trace.Type;

export const StoredLog = Schema.Struct({ hash: Schema.String, bytes: Schema.Number });
export type StoredLog = typeof StoredLog.Type;

export const CheckEntry = Schema.Struct({
  ...LineFields,
  check: CheckResult,
  version: Schema.String,
  usd: Schema.Number,
  unpriced: OptionalText,
  item: OptionalText,
  exit: Schema.optionalKey(Schema.Number),
  log: Schema.optionalKey(StoredLog),
  later: Flag,
  used: ResourceUsage,
});
export type CheckEntry = typeof CheckEntry.Type;

export const TimelineLine = Schema.Union([Trace, CheckEntry]);
export type TimelineLine = typeof TimelineLine.Type;

export const formatReason = ({ reason, waiting }: Pick<Run, 'reason' | 'waiting'>) =>
  waiting && 'id' in waiting
    ? `waiting on ${waiting.id}`
    : waiting && 'why' in waiting
      ? waiting.why
      : waiting
        ? 'Stopped by an engine error.'
        : reason;

export const isWaitingOnPeople = (run: Partial<Pick<Run, 'status' | 'waiting'>>) =>
  run.status === 'waiting' && run.waiting === undefined;
