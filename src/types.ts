import { Data, Effect, Formatter, type Redacted, Schema, type Stream, Struct, type Types } from 'effect';
import { Applied, PositiveInt, Event, Move, VerbCall, Subject } from './event.ts';
import { PluginMetadata, ownerPattern } from './meta.ts';
import { OptionalText, ProposalKind } from './proposal.ts';
import { CheckMode, ResultType } from './result.ts';

export const sandboxImage = 'agentgraph-sandbox:local';

export const dockerRunArgs = [
  'run',
  '--log-driver',
  'none',
  '--pull',
  'never',
  '--cap-drop=ALL',
  '--security-opt',
  'no-new-privileges=true',
];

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

const Flag = Schema.optionalKey(Schema.Literal(true));
const Waiting = Schema.optionalKey(
  Schema.Union([
    Schema.Struct({ on: Schema.Literal('run'), id: Schema.String }),
    Schema.Struct({
      on: Schema.Literal('engine'),
      error: Schema.optionalKey(Schema.String),
    }),
    Schema.Struct({ on: Schema.String.check(Schema.isPattern(ownerPattern)), why: Schema.String }),
  ])
);

export const CheckResult = Schema.Struct({
  check: Schema.String,
  pass: Schema.Boolean,
  value: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  share: Schema.optionalKey(Schema.Number),
  empty: Flag,
  na: Flag,
  findings: OptionalText,
  ms: Schema.Number,
});
export type CheckResult = Types.Mutable<typeof CheckResult.Type>;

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

export const NewsCursor = Schema.Struct({ at: Schema.String, base: OptionalText });
export type NewsCursor = Types.Mutable<typeof NewsCursor.Type>;
const SavedSession = Schema.Struct({
  id: Schema.String,
  home: Schema.String,
  harness: Schema.optionalKey(Schema.String),
  same: Schema.optionalKey(Schema.Literal(true)),
  newsCursor: Schema.optionalKey(NewsCursor),
});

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
  eventCursor: OptionalText,
  replyTo: Schema.optionalKey(
    Schema.mutable(Schema.Array(Schema.Struct({ issue: PositiveInt, id: OptionalText, under: OptionalText })))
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
  checkout: Schema.optionalKey(Schema.Struct({ branch: OptionalText, base: Schema.String })),
  startCommit: OptionalText,
  pendingChecks: Schema.optionalKey(Strings),
  pendingComments: Flag,
  started: Schema.String,
  ended: OptionalText,
});

const RunFields = {
  ...Checkpoint.fields,
  meta: Schema.optionalKey(PluginMetadata),
  title: OptionalText,
  body: OptionalText,
  sessions: Schema.Record(Schema.String, SavedSession),
  judges: Schema.optionalKey(Schema.Record(Schema.String, SavedSession)),
  feedback: OptionalText,
  reported: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  answers: Schema.optionalKey(
    Schema.mutable(Schema.Array(Schema.Struct({ question: Schema.String, answer: Schema.String, retried: Flag })))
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
  statusUnsynced: Flag,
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

export const CommandSettings = Schema.Record(
  Schema.String,
  Schema.Union([Schema.Boolean, Schema.Array(Schema.String)])
);

export const CommandLimits = Schema.Struct({
  memory: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter(
        value => {
          const match = /^(\d+)([bkmg]?)$/i.exec(value);
          const bytes = match ? Number(match[1]) * 1024 ** 'bkmg'.indexOf((match[2] || 'b').toLowerCase()) : 0;
          return (bytes >= 6 * 1024 ** 2 && bytes <= 64 * 1024 ** 3) || 'expected a Docker size from 6m to 64g';
        },
        { representation: { id: 'docker-size', payload: { minimum: '6m', maximum: '64g' } } }
      )
    )
  ),
  cpus: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0.01, maximum: 64 }))),
});

const { TaggedError: makeErrorClass } = Schema;
export class SandboxError extends makeErrorClass<SandboxError>()('SandboxError', {
  reason: Schema.Literals(['timeout', 'infra', 'host']),
  detail: Schema.String,
}) {
  override get message() {
    return this.detail || this.reason;
  }
}

export const makeInfraError = (detail: string) => new SandboxError({ reason: 'infra', detail });

export type SandboxCommand = {
  limits?: typeof CommandLimits.Type;
  tools?: { url: string; host: string };
  cmd: string;
  args: string[];
  dir: string;
  graph?: string;
  home?: string;
  input?: string;
  output?: string;
  readonly?: boolean;
  env: Record<string, string>;
  secrets?: Record<string, Redacted.Redacted>;
  network: 'none' | 'proxy' | 'open';
  minutes: number;
};

export const ResourceUsage = Schema.optionalKey(Schema.Struct({ peak: Schema.Number, cpu: Schema.Number, oom: Flag }));

export type CommandExit = { code: number; output: string; used?: typeof ResourceUsage.Type };

export const Checkout = Schema.Struct({
  dir: Schema.String,
  base: Schema.mutableKey(Schema.String),
  head: Schema.mutableKey(OptionalText),
  published: Schema.mutableKey(OptionalText),
  git: Schema.Struct({ GIT_DIR: Schema.String, GIT_WORK_TREE: Schema.String, GIT_INDEX_FILE: OptionalText }),
});
export type Checkout = typeof Checkout.Type & {
  saved?: string;
  ready?: boolean;
  env?: Extract<Trace, { env: unknown }>['env'];
  input: string;
  written?: () => Promise<number | undefined>;
  image?: { id: string; packages: Record<string, string> };
};

export const formatCause = (cause: unknown): string => {
  try {
    if (cause instanceof Error) return cause.message;
    if (typeof cause === 'string') return cause;
    const util = globalThis.process?.getBuiltinModule?.('node:util');
    return util ? util.inspect(cause, { depth: 2 }) : Formatter.format(cause);
  } catch {
    return 'an unprintable value';
  }
};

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

const End = Schema.Struct({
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
  End,
]);
export type SessionEvent = typeof SessionEvent.Type;

export const StopReason = Schema.Literals(['timeout', 'stalled', 'budget', 'provider', 'login', 'human', 'sandbox']);

export class SessionStop extends Data.TaggedError('SessionStop')<{
  reason: typeof StopReason.Type;
  detail?: string;
}> {}

const LineFields = { at: Schema.String, step: Schema.String };

export const Trace = Schema.Union([
  Schema.Struct({
    ...LineFields,
    prompt: SessionSpec,
    key: OptionalText,
    item: OptionalText,
    aside: Schema.optionalKey(
      Schema.Struct({ issue: Schema.optionalKey(PositiveInt), comment: OptionalText, review: Flag })
    ),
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
      ended: Schema.Union([End.fields.ended, StopReason]),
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
  Schema.Struct({ ...LineFields, call: VerbCall, meta: RunFields.meta }),
  Schema.Struct({ ...LineFields, inputs: Schema.Struct({ since: Schema.String }) }),
  Schema.Struct({ ...LineFields, handled: Schema.Struct({ events: Strings, why: OptionalText }) }),
  Schema.Struct({ ...LineFields, owned: Schema.Struct({ events: Strings }) }),
  Schema.Struct({ ...LineFields, tried: Schema.Struct({ events: Strings, why: Schema.String }) }),
  Schema.Struct({
    ...LineFields,
    hook: Schema.Struct({
      event: Schema.String,
      plugin: Schema.String,
      move: Schema.optionalKey(Move),
      why: OptionalText,
      usd: Schema.optionalKey(Schema.Finite),
    }),
  }),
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

export class TrackerError extends makeErrorClass<TrackerError>()('TrackerError', {
  status: Schema.optionalKey(Schema.Number),
  message: Schema.String,
  moved: Schema.optionalKey(Schema.Literal(true)),
}) {}

export class StoreError extends Data.TaggedError('StoreError')<{ path: string; cause: unknown }> {
  override get message() {
    const cause = formatCause(this.cause);
    return cause.startsWith(this.path) ? cause : `${this.path}: ${cause}`;
  }
}

export type InstanceHost = {
  readonly data: string;
  readonly checks?: Readonly<Record<string, Check & { version: string }>>;
  readonly store: {
    getRecord: (id: string) => Effect.Effect<RunRecord | undefined, StoreError>;
    list: (filter?: Partial<Pick<Run, 'workflow' | 'subject' | 'status'>>) => Effect.Effect<Run[], StoreError>;
    listRecords: (filter?: Parameters<InstanceHost['store']['list']>[0]) => Effect.Effect<RunRecord[], StoreError>;
    read: (id: string, from?: number) => Stream.Stream<Trace, StoreError>;
    readChecks: (id: string) => Effect.Effect<CheckEntry[], StoreError>;
    readLog: (hash: string) => Effect.Effect<string | undefined, StoreError>;
  };
  readonly tracker: {
    readEvents: (cursor: string) => Effect.Effect<Event[], TrackerError>;
  };
};

export const formatReason = ({ reason, waiting }: Pick<Run, 'reason' | 'waiting'>) =>
  waiting && 'id' in waiting
    ? `waiting on ${waiting.id}`
    : waiting && 'why' in waiting
      ? waiting.why
      : waiting
        ? `Stopped by an engine error${waiting.error ? ` (${waiting.error})` : ''}.`
        : reason;

export const isWaitingOnPeople = (run: Partial<Pick<Run, 'status' | 'waiting'>>) =>
  run.status === 'waiting' && (run.waiting === undefined || 'why' in run.waiting);
