import { Result, Schema, SchemaRepresentation } from 'effect';
import { Rpc } from 'effect/rpc';
import { Event, issueStatuses } from './event.ts';
import { getSha } from './hash.ts';
import { JsonValue } from './meta.ts';
import { Watch } from './result.ts';

export const Status = Schema.Literals(issueStatuses);

const { TaggedError: makeErrorClass } = Schema;
export class Refused extends makeErrorClass<Refused>()('Refused', { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

export type Request = Rpc.AnyWithProps;
type Codec = Schema.Codec<unknown, unknown>;

export const readRequest = ({ _tag, payloadSchema, successSchema, errorSchema }: Request) => {
  const shape = SchemaRepresentation.toRepresentations([payloadSchema.ast, successSchema.ast, errorSchema.ast]);
  const codecs = { payload: payloadSchema as Codec, success: successSchema as Codec, error: errorSchema as Codec };
  return { name: _tag, ...codecs, digest: getSha(JSON.stringify(shape), 16) };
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

export interface Requests {
  'status.changed': typeof StatusChanged;
  'session.checked': typeof SessionChecked;
}

export const sent: Readonly<Record<string, { request: Request; hook: 'status' | 'session' }>> = {
  'status.changed': { request: StatusChanged, hook: 'status' },
  'session.checked': { request: SessionChecked, hook: 'session' },
};

export type Subject = { plugin: string; id: string };
export type Binding = { caller: string; subject: Subject | undefined; operation: string };

export const readFailure = (error: unknown) =>
  error instanceof RequestFailure
    ? { failure: error.failure }
    : typeof error === 'object' && error !== null && Object.hasOwn(error, '_tag')
      ? { failure: { ...error } }
      : {};
