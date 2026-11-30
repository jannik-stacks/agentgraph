import { Result, Schema, SchemaRepresentation } from 'effect';
import { Rpc, RpcSchema } from 'effect/rpc';
import { Event, issueStatuses, type Subject } from './event.ts';
import { getSha } from './hash.ts';
import { isRecord, JsonValue } from './meta.ts';
import { Watch } from './result.ts';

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
  const { payload, success, error } = readRequest(request);
  const result = await run(runCodec(where, 'payload', payload, how, input)).catch((thrown: unknown) => {
    if (how === 'encode' && thrown instanceof RequestFailure)
      throw runCodec(where, 'error', error, 'decode', thrown.failure);
    if (how === 'decode' && Schema.is(error)(thrown))
      throw new RequestFailure(`${where} failed: ${String(thrown)}`, runCodec(where, 'error', error, 'encode', thrown));
    if (thrown instanceof StrayError) throw thrown;
    throw new StrayError(`${where} threw outside its error schema: ${String(thrown)}`, { cause: thrown });
  });
  return runCodec(where, 'result', success, how === 'encode' ? 'decode' : 'encode', result);
};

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
export const ReadInstances = Rpc.make('instances.read', {
  success: Schema.Array(Schema.Struct({ name: Schema.String, on: OnBlocks })),
});

export const sent = {
  'status.changed': { request: StatusChanged, hook: 'status' },
  'session.checked': { request: SessionChecked, hook: 'session' },
  events: { request: Events, hook: 'watch' },
} as const;
export type Requests = { [R in keyof typeof sent]: (typeof sent)[R]['request'] };

export type Binding = { caller: string; subject: Subject | undefined; operation: string };

export const readFailure = (error: unknown) => (error instanceof RequestFailure ? { failure: error.failure } : {});
