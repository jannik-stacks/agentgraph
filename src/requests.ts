import { Context, Schema, Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import { type Applied, Event, issueStatuses } from './event.ts';
import { JsonValue } from './meta.ts';
import { FieldProposal } from './proposal.ts';
import { Watch } from './result.ts';

export const Status = Schema.Literals(issueStatuses);

const { TaggedError: makeErrorClass } = Schema;
export class Refused extends makeErrorClass<Refused>()('Refused', { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

const Many = Context.Reference<boolean>('agentgraph/many', { defaultValue: () => false });

export type Request = Rpc.AnyWithProps;
type Codec = Schema.Codec<unknown, unknown>;

export const readRequest = (request: Request) => ({
  name: request._tag,
  payload: request.payloadSchema as Codec,
  success: request.successSchema as Codec,
  error: request.errorSchema as Codec,
  many: Context.get(request.annotations, Many),
});

const StatusChanged = Rpc.make('status.changed', {
  payload: { from: Schema.optionalKey(Status), to: Status },
  error: Refused,
}).annotate(Many, true);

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
}).annotate(Many, true);

export interface Requests {
  'status.changed': typeof StatusChanged;
  'session.checked': typeof SessionChecked;
}

export const sent: Readonly<Record<string, { request: Request; hook: 'status' | 'session' }>> = {
  'status.changed': { request: StatusChanged, hook: 'status' },
  'session.checked': { request: SessionChecked, hook: 'session' },
};

export type HandlerHost = {
  issue: number;
  write: (issue: number, proposal: typeof FieldProposal.Type) => Promise<typeof Applied.Type>;
};

const FieldPayload = FieldProposal.mapFields(Struct.omit(['kind']));

export const handled: Readonly<Record<string, (payload: unknown, host: HandlerHost) => Promise<void>>> = {
  'board.setField': async (payload, { issue, write }) => {
    const applied = await write(issue, { kind: 'field', ...Schema.decodeUnknownSync(FieldPayload)(payload) });
    if (!applied.ok) throw new Refused({ reason: applied.reason ?? 'the tracker refused the field' });
  },
};
