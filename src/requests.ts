import type { KeyLocation } from './keys.ts';
import { type Redacted, Result, Schema, SchemaRepresentation } from 'effect';
import { Rpc, RpcSchema } from 'effect/rpc';
import { Applied, NonNegativeInt, PositiveInt, type Subject, VerbCall } from './event.ts';
import { Event } from './plugins/events.ts';
import { getSha } from './hash.ts';
import { isRecord, JsonValue } from './meta.ts';
import { type Draft, CommentId, OptionalText } from './proposal.ts';
import { PolicyWatch, UsageCursor, UsageSample, Watch } from './result.ts';
import { Checkpoint, Frozen, Run, RunRecord, RunMetadata, Write } from './record.ts';
import { Workspace } from './types.ts';
import { StopReason, Positive } from './schemas.ts';
import { CommandLimits, Flag, ResourceUsage, SandboxError } from './exec.ts';

const { TaggedError: makeErrorClass } = Schema;
export class Refused extends makeErrorClass<Refused>()('Refused', { reason: Schema.String, busy: Flag }) {
  override get message() {
    return this.reason;
  }
}

export type PluginRequest = Rpc.AnyWithProps;
type Codec = Schema.Codec<unknown, unknown>;

export const readRequest = ({ payloadSchema, successSchema, errorSchema }: PluginRequest) => {
  const stream = RpcSchema.isStreamSchema(successSchema);
  const [success, error] = stream ? [successSchema.success, successSchema.error] : [successSchema, errorSchema];
  return { payload: payloadSchema as Codec, success: success as Codec, error: error as Codec, stream };
};

const digests = new WeakMap<PluginRequest, string>();

export const readDigest = (request: PluginRequest) => {
  const known = digests.get(request);
  if (known) return known;
  const { payload, success, error, stream } = readRequest(request);
  const shape = SchemaRepresentation.toRepresentations([payload.ast, success.ast, error.ast]);
  const text = JSON.stringify({ stream, shape }, (_, value: unknown) => {
    if (isRecord(value) && value._tag === 'Filter' && !value.representation)
      throw new Error(`request ${request._tag} has a check its digest cannot represent; use a built-in check`);
    return value;
  });
  const digest = getSha(text, 16);
  digests.set(request, digest);
  return digest;
};

export const runCodec = (where: string, part: string, codec: Codec, how: 'encode' | 'decode', value: unknown) => {
  const converted =
    how === 'encode' ? Schema.encodeUnknownResult(codec)(value) : Schema.decodeUnknownResult(codec)(value);
  if (Result.isSuccess(converted)) return converted.success;
  throw new Error(`${where}: the ${part} does not match the request: ${converted.failure.message}`);
};

export class RequestFailure extends Error {
  readonly failure: unknown;
  constructor(message: string, failure: unknown) {
    super(message);
    this.failure = failure;
  }
}

class StrayError extends Error {}

export const runRequest = async (
  where: string,
  request: PluginRequest | undefined,
  how: 'encode' | 'decode',
  input: unknown,
  run: (payload: unknown) => Promise<unknown>
) => {
  if (!request) return run(input);
  const { payload, success, error, stream } = readRequest(request);
  const fail = (thrown: unknown): never => {
    if (how === 'encode' && thrown instanceof RequestFailure)
      throw runCodec(where, 'error', Schema.Union([error, Refused]), 'decode', thrown.failure);
    if (how === 'decode' && Schema.is(error)(thrown))
      throw new RequestFailure(`${where} failed: ${String(thrown)}`, runCodec(where, 'error', error, 'encode', thrown));
    if (thrown instanceof StrayError) throw thrown;
    throw new StrayError(`${where} threw outside its error schema: ${String(thrown)}`, { cause: thrown });
  };
  const result = await run(runCodec(where, 'payload', payload, how, input)).catch(fail);
  const convert = (part: string, value: unknown) =>
    runCodec(where, part, success, how === 'encode' ? 'decode' : 'encode', value);
  return stream
    ? mapItems(result as AsyncIterable<unknown>, item => convert('item', item), fail)
    : convert('result', result);
};

async function* mapItems(
  items: AsyncIterable<unknown>,
  convert: (item: unknown) => unknown,
  fail: (e: unknown) => never
) {
  const iterator = items[Symbol.asyncIterator]();
  try {
    for (let next = await iterator.next().catch(fail); !next.done; next = await iterator.next().catch(fail))
      yield convert(next.value);
  } finally {
    await iterator.return?.();
  }
}

const Spend = Schema.Struct({
  usd: Schema.Finite,
  input: Schema.Finite,
  output: Schema.Finite,
  unpriced: OptionalText,
});

export const RunRecordView = RunRecord.mapFields(f => ({
  ...f,
  instance: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  steps: Schema.optionalKey(Schema.Array(Schema.String)),
  spend: Schema.optionalKey(Spend),
}));

export const RunView = RunRecordView.mapFields(fields => ({ ...fields, subject: Run.fields.subject }));

const StatusChanged = Rpc.make('status.changed', {
  payload: {
    run: RunRecordView,
    from: Schema.optionalKey(Schema.Struct({ status: Run.fields.status, step: Schema.String })),
  },
  success: Schema.Union([Schema.Struct({ watch: Schema.optionalKey(Watch) }), Schema.Void]),
  error: Refused,
});

const Verdict = Schema.Struct({
  problems: Schema.Array(Schema.String),
  answer: Flag,
  end: Schema.optionalKey(Schema.Struct({ problems: Schema.Array(Schema.String), replace: Flag })),
});

export const FreezeDrafts = Rpc.make('drafts.freeze', {
  payload: {
    run: RunRecordView,
    ensure: Flag,
    aside: Schema.optionalKey(Schema.String),
    frozen: Schema.optionalKey(Frozen.fields.drafts),
    position: Schema.optionalKey(Schema.Int),
    tools: Schema.optionalKey(Schema.Array(Schema.String)),
    replying: Flag,
    held: Flag,
    pulled: Flag,
    untouched: Flag,
    changed: Flag,
    dirty: Flag,
    base: Schema.optionalKey(Schema.String),
    to: Schema.optionalKey(PositiveInt),
  },
  success: Schema.Struct({
    drafts: Schema.Array(Schema.Unknown),
    verdict: Schema.optionalKey(Verdict),
    plan: Schema.optionalKey(Schema.Array(Write)),
  }),
  error: Refused,
});

export const SessionResult = Schema.UndefinedOr(
  Schema.Struct({
    wait: Schema.optionalKey(Schema.NonEmptyString),
    call: Schema.optionalKey(
      Schema.Struct({
        verb: Schema.Literals(['stop', 'cancel']),
        input: Schema.Struct({ why: Schema.NonEmptyString }),
        reason: Schema.optionalKey(StopReason),
      })
    ),
    minutes: Schema.optionalKey(Positive),
    costNote: OptionalText,
    watch: Schema.optionalKey(Watch),
  })
);

const RunId = { id: Schema.String, instance: Schema.optionalKey(Schema.String) };
const PolicyScope = { id: OptionalText, instance: OptionalText };
const makePolicyScope = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.Struct({ ...PolicyScope, ...fields }).check(
    Schema.makeFilter(
      scope => ('id' in scope && !!scope.id) || ('instance' in scope && !!scope.instance) || 'name a run or instance',
      {
        representation: { id: 'policy-scope', payload: {} },
      }
    )
  );

const SessionChecked = Rpc.make('session.checked', {
  payload: {
    run: Schema.Struct(RunId),
    labels: Schema.optionalKey(Schema.Array(Schema.String)),
    events: Schema.optionalKey(Schema.Array(Event)),
    spend: Spend,
    minutes: Schema.Finite,
    stop: Schema.optionalKey(Schema.Literal('timeout')),
  },
  success: SessionResult,
});

const OnBlocks = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown));
export const TrackerBinding = Schema.Struct({
  plugin: Schema.String,
  dir: Schema.optionalKey(Schema.String),
  trust: Schema.optionalKey(Schema.Array(Schema.String)),
  as: Schema.optionalKey(Schema.String),
  studio: Schema.optionalKey(Schema.String),
});
const ServedInstances = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    repo: Schema.String,
    every: Schema.Number,
    data: Schema.String,
    on: OnBlocks,
    commands: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    router: OptionalText,
    stacks: Flag,
    branches: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    tracker: Schema.optionalKey(TrackerBinding),
  })
);

const InstancesChanged = Rpc.make('instances.changed', {
  payload: { instances: ServedInstances },
  success: Schema.Union([Schema.Struct({ due: Schema.optional(Schema.Finite) }), Schema.Void]),
  error: Refused,
});

const Why = { why: Schema.NonEmptyString };
const Step = { step: Schema.optionalKey(Schema.NonEmptyString) };
const SubjectNumber = Schema.String.check(Schema.isPattern(/^[1-9]\d*$/));
const Time = Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/));
const changeRun = <T extends string, F extends Schema.Struct.Fields>(tag: T, input: F) =>
  Rpc.make(tag, {
    payload: {
      ...RunId,
      reply: Schema.optionalKey(PositiveInt),
      at: Schema.optionalKey(Time),
      actor: OptionalText,
      key: OptionalText,
      ...input,
    },
    success: RunRecordView,
    error: Refused,
  });

export const engine = {
  listWatches: Rpc.make('watch.list', {
    payload: makePolicyScope({}),
    success: Schema.Array(Schema.Struct({ key: Schema.String, revision: Schema.String })),
    error: Refused,
  }),
  readUsage: Rpc.make('usage.read', {
    payload: { instance: Schema.String, after: Schema.optionalKey(UsageCursor) },
    success: Schema.Struct({ samples: Schema.Array(UsageSample), through: UsageCursor }),
    error: Refused,
  }),
  setMeasure: Rpc.make('measure.set', {
    payload: {
      instance: Schema.String,
      key: Schema.NonEmptyString,
      value: Schema.Finite,
      through: UsageCursor,
      validForMs: Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 86400000 })),
    },
    success: Schema.Struct({ revision: Schema.NonEmptyString }),
    error: Refused,
  }),
  setWatch: Rpc.make('watch.set', {
    payload: makePolicyScope({ key: Schema.NonEmptyString, ...PolicyWatch.fields }),
    success: Schema.Struct({ revision: Schema.NonEmptyString }),
    error: Refused,
  }),
  removeWatch: Rpc.make('watch.remove', {
    payload: makePolicyScope({ key: Schema.NonEmptyString, revision: Schema.NonEmptyString }),
    success: Schema.Struct({ removed: Schema.Boolean }),
    error: Refused,
  }),
  readInstances: Rpc.make('instances.read', { success: ServedInstances, error: Refused }),
  startRun: Rpc.make('run.start', {
    payload: {
      instance: Schema.String,
      workflow: Schema.String,
      subject: Schema.optionalKey(SubjectNumber),
      text: Schema.optionalKey(Schema.NonEmptyString),
      comment: Schema.optionalKey(CommentId),
      actor: OptionalText,
      at: Schema.optionalKey(Time),
      key: OptionalText,
      ...Step,
    },
    success: RunRecordView,
    error: Refused,
  }),
  restoreRuns: Rpc.make('runs.restore', {
    payload: { instance: Schema.String, runs: Schema.optionalKey(Schema.Array(Checkpoint)) },
    success: Schema.Struct({ needed: Schema.Boolean }),
    error: Refused,
  }),
  tellRun: changeRun('run.tell', {
    text: Schema.NonEmptyString,
    comment: Schema.optionalKey(CommentId),
  }),
  inputRun: Rpc.make('run.input', {
    payload: {
      ...RunId,
      text: Schema.NonEmptyString,
      key: Schema.NonEmptyString,
      mode: Schema.optionalKey(Schema.Literals(['queue', 'steer'])),
    },
    success: Schema.Struct({ id: Schema.String, status: Schema.Literal('queued') }),
    error: Refused,
  }),
  readInput: Rpc.make('run.input.read', {
    payload: { ...RunId, call: Schema.NonEmptyString },
    success: Schema.Union([
      Schema.Struct({ id: Schema.String, status: Schema.Literals(['queued', 'delivered']) }),
      Schema.Struct({ id: Schema.String, status: Schema.Literal('refused'), why: Schema.String }),
    ]),
    error: Refused,
  }),
  endSession: changeRun('session.end', Why),
  stopRun: changeRun('run.stop', Why),
  moveRun: changeRun('run.move', { move: Schema.Literals(['pass', 'back']), why: OptionalText }),
  restartRun: changeRun('run.restart', Step),
  resumeRun: changeRun('run.resume', {}),
  archiveRun: changeRun('run.archive', {}),
  unarchiveRun: changeRun('run.unarchive', {}),
  readRun: Rpc.make('run.read', { payload: RunId, success: Schema.Struct({ run: RunRecordView }), error: Refused }),
  setRunMetadata: Rpc.make('run.metadata.set', {
    payload: { ...RunId, metadata: RunMetadata },
    error: Refused,
  }),
  listCalls: Rpc.make('call.list', { payload: RunId, success: Schema.Array(VerbCall), error: Refused }),
  writeTrace: Rpc.make('trace.write', {
    payload: Schema.Union([
      Schema.Struct({ ...RunId, data: JsonValue }),
      Schema.Struct({ ...RunId, applied: Applied }),
      Schema.Struct({ ...RunId, events: Schema.Array(Event) }),
    ]),
    success: Schema.Struct({ at: Schema.String }),
    error: Refused,
  }),
  listRuns: Rpc.make('run.list', {
    payload: {
      instance: Schema.optionalKey(Schema.String),
      subject: Schema.optionalKey(Schema.String),
      workflow: Schema.optionalKey(Schema.String),
      live: Schema.optionalKey(Schema.Boolean),
    },
    success: Schema.Array(RunRecordView),
    error: Refused,
  }),
};

const EnvName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/));
const Reference = Schema.NonEmptyString;

export const RunCommand = Rpc.make('command.run', {
  payload: {
    session: Reference,
    argv: Schema.NonEmptyArray(Schema.String),
    workspace: Schema.Struct({
      work: Reference,
      home: Schema.optionalKey(Reference),
      graph: Schema.optionalKey(Reference),
      input: Schema.optionalKey(Reference),
      output: Schema.optionalKey(Reference),
    }),
    profile: Schema.Struct({
      network: Schema.Literals(['none', 'proxy', 'open']),
      readonly: Schema.optionalKey(Schema.Literal(true)),
      limits: Schema.optionalKey(CommandLimits),
      tools: Schema.optionalKey(Schema.Struct({ url: Schema.String, host: Schema.String })),
    }),
    env: Schema.Record(EnvName, Schema.String),
    credentials: Schema.Record(EnvName, Reference),
    timeoutMs: Positive,
  },
  success: Schema.Union([
    Schema.Struct({ type: Schema.Literal('line'), offset: PositiveInt, text: Schema.String }),
    Schema.Struct({ type: Schema.Literal('exit'), offset: PositiveInt, code: Schema.Int, used: ResourceUsage }),
  ]),
  error: SandboxError,
  stream: true,
});

export const ReplayCommand = Rpc.make('command.replay', {
  payload: { dir: Reference, session: Reference, after: NonNegativeInt },
  success: RunCommand.successSchema.success,
  error: SandboxError,
  stream: true,
});

export const OpenWorkspace = Rpc.make('workspace.open', {
  payload: { run: OptionalText, restore: OptionalText, owner: Schema.String },
  success: Workspace.mapFields(fields => ({ ...fields, lease: Schema.NonEmptyString })),
  error: SandboxError,
});

export const CloseWorkspace = Rpc.make('workspace.close', {
  payload: { work: Reference, lease: Schema.NonEmptyString },
  error: SandboxError,
});

export const ReadCredential = Rpc.make('credential.read', {
  payload: { reference: Reference },
  success: Schema.String,
  error: Refused,
});

export const CheckLogin = Rpc.make('login.check', {
  payload: {
    url: Schema.String,
    headers: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Array(Schema.String)])),
    form: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  },
  success: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('user'), user: Schema.String }),
    Schema.Struct({ kind: Schema.Literal('login'), url: Schema.String }),
    Schema.Struct({ kind: Schema.Literal('refuse'), why: Schema.String }),
  ]),
});

export const CallTool = Rpc.make('tool.call', {
  payload: { ...RunId, attempt: OptionalText, session: Schema.String, tool: Schema.String, input: Schema.Unknown },
  success: JsonValue,
  error: Refused,
});

export const Handle = Schema.Struct({
  digest: Schema.String,
  stream: Schema.optionalKey(Schema.Literal(true)),
  tools: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({ description: Schema.String, input: Schema.Record(Schema.String, Schema.Unknown) })
    )
  ),
});

export const sent = {
  'status.changed': { request: StatusChanged, hook: 'status' },
  'session.checked': { request: SessionChecked, hook: 'session' },
  'instances.changed': { request: InstancesChanged, hook: 'instances' },
  'drafts.freeze': { request: FreezeDrafts, hook: 'drafts' },
} as const;
export type Requests = { [R in keyof typeof sent]: (typeof sent)[R]['request'] };

export type Binding = { caller: string; subject: Subject | undefined; operation: string };

export type Answer<R> = [Rpc.SuccessChunk<R>] extends [never]
  ? Promise<Rpc.Success<R>>
  : AsyncIterable<Rpc.SuccessChunk<R>>;

export type RequestContext<K> = Binding & {
  keys: {
    [P in keyof K]: K[P] extends { at: readonly ('on' | 'agent' | 'check')[] }
      ? undefined
      : Schema.Schema.Type<K[P] extends { schema: infer S } ? S : K[P]>;
  };
  call: <R extends PluginRequest>(request: R, input: Rpc.Payload<R>) => Promise<Awaited<Answer<R>>>;
  files: { dir: string };
  claim?: (at: KeyLocation, name: string, key: string, step?: string) => Promise<unknown>;
  log(line: string): void;
  signal: AbortSignal;
  tracker?: typeof TrackerBinding.Type;
};

export type RequestHost = Omit<RequestContext<unknown>, 'keys' | 'files'> & {
  settings: unknown;
  env: Readonly<Record<string, Redacted.Redacted>>;
  files: RequestContext<unknown>['files'] & {
    read: (path: string) => Promise<string | undefined>;
    write: (path: string, text: string) => Promise<void>;
  };
} & Partial<{
    send: (request: string, digest: string, input: unknown, signal?: AbortSignal) => Promise<unknown>;
    repo: string;
    key: unknown;
    write: (issue: number, proposal: typeof Draft.Type) => Promise<typeof Applied.Type>;
    readFile: (ref: string) => Promise<{ bytes: Uint8Array; type: 'image/png' | 'image/jpeg' }>;
  }>;
export type RequestHook = (payload: unknown, host: RequestHost) => Promise<unknown>;
