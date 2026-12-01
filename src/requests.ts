import { Result, Schema, SchemaRepresentation } from 'effect';
import { Rpc, RpcSchema } from 'effect/rpc';
import { Event, issueStatuses, type Subject } from './event.ts';
import { getSha } from './hash.ts';
import { isRecord, JsonValue } from './meta.ts';
import { Watch } from './result.ts';
import { CommandLimits, ResourceUsage, SandboxError } from './types.ts';

export const Status = Schema.Literals(issueStatuses);

const { TaggedError: makeErrorClass } = Schema;
export class Refused extends makeErrorClass<Refused>()('Refused', { reason: Schema.String }) {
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

export const readDigest = (request: PluginRequest) => {
  const { payload, success, error, stream } = readRequest(request);
  const shape = SchemaRepresentation.toRepresentations([payload.ast, success.ast, error.ast]);
  const text = JSON.stringify({ stream, shape }, (_, value: unknown) => {
    if (isRecord(value) && value._tag === 'Filter' && !value.representation)
      throw new Error(`request ${request._tag} has a check its digest cannot represent; use a built-in check`);
    return value;
  });
  return getSha(text, 16);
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
      throw runCodec(where, 'error', error, 'decode', thrown.failure);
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

const StatusChanged = Rpc.make('status.changed', {
  payload: { from: Schema.optionalKey(Status), to: Status },
  error: Refused,
});

export const SessionResult = Schema.UndefinedOr(
  Schema.Struct({
    meta: Schema.optionalKey(JsonValue),
    call: Schema.optionalKey(
      Schema.Struct({
        verb: Schema.Literals(['wait', 'stop', 'cancel']),
        input: Schema.Struct({ why: Schema.NonEmptyString }),
      })
    ),
    minutes: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
    costNote: Schema.optionalKey(Schema.String),
    watch: Schema.optionalKey(Watch),
  })
);

const SessionChecked = Rpc.make('session.checked', {
  payload: {
    labels: Schema.optionalKey(Schema.Array(Schema.String)),
    events: Schema.optionalKey(Schema.Array(Event)),
    spend: Schema.Struct({ usd: Schema.Finite, unpriced: Schema.optionalKey(Schema.String) }),
    minutes: Schema.Finite,
    stop: Schema.optionalKey(Schema.Literal('timeout')),
  },
  success: SessionResult,
});

export const Events = Rpc.make('events', {
  success: Schema.Struct({ instance: Schema.String, event: Event }),
  stream: true,
});

const OnBlocks = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown));
const Instance = Schema.Struct({ name: Schema.String, repo: Schema.String, every: Schema.Number, on: OnBlocks });
export const ReadInstances = Rpc.make('instances.read', { success: Schema.Array(Instance) });
export const Deliver = Rpc.make('watch.deliver', {
  payload: { instance: Schema.String, events: Schema.Array(Event), sweep: Schema.optionalKey(Schema.Literal(true)) },
  success: Schema.Union([
    Schema.Struct({ added: Schema.Number, dropped: Schema.Number }),
    Schema.Struct({ why: Schema.String }),
  ]),
});

const EnvName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/));
const Reference = Schema.NonEmptyString;

export const RunCommand = Rpc.make('command.run', {
  payload: {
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
    timeoutMs: Schema.Finite.check(Schema.isGreaterThan(0)),
  },
  success: Schema.Union([
    Schema.Struct({ type: Schema.Literal('line'), text: Schema.String }),
    Schema.Struct({ type: Schema.Literal('exit'), code: Schema.Int, used: ResourceUsage }),
  ]),
  error: SandboxError,
  stream: true,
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

export const sent = {
  'status.changed': { request: StatusChanged, hook: 'status' },
  'session.checked': { request: SessionChecked, hook: 'session' },
  events: { request: Events, hook: 'events' },
} as const;
export type Requests = { [R in keyof typeof sent]: (typeof sent)[R]['request'] };

export type Binding = { caller: string; subject: Subject | undefined; operation: string };
