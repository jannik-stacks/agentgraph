import { Context, Schema, Struct } from 'effect';
import { Rpc, RpcSchema } from 'effect/rpc';
import { type Applied, Event, issueStatuses } from './event.ts';
import { FieldProposal } from './proposal.ts';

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

export const readRequest = (request: Request) => {
  const stream = RpcSchema.isStreamSchema(request.successSchema);
  return {
    name: request._tag,
    payload: request.payloadSchema as Codec,
    success: (stream ? request.successSchema.success : request.successSchema) as Codec,
    error: (stream ? request.successSchema.error : request.errorSchema) as Codec,
    many: Context.get(request.annotations, Many),
    stream,
  };
};

const StatusChanged = Rpc.make('status.changed', {
  payload: { from: Schema.optionalKey(Status), to: Status },
  error: Refused,
}).annotate(Many, true);

export const Events = Rpc.make('events', {
  success: Schema.Struct({ instance: Schema.String, event: Event }),
  stream: true,
}).annotate(Many, true);

const OnBlocks = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown));
export const ReadInstances = Rpc.make('instances.read', {
  success: Schema.Array(Schema.Struct({ name: Schema.String, on: OnBlocks })),
});

export interface Requests {
  'status.changed': typeof StatusChanged;
  events: typeof Events;
  'instances.read': typeof ReadInstances;
}

export const sent: Readonly<Record<string, { request: Request; hook: 'status' | 'watch' }>> = {
  'status.changed': { request: StatusChanged, hook: 'status' },
  events: { request: Events, hook: 'watch' },
};

export type HandlerHost = {
  issue: number;
  write: (issue: number, proposal: typeof FieldProposal.Type) => Promise<typeof Applied.Type>;
  readInstances: () => Promise<unknown>;
};

const FieldPayload = FieldProposal.mapFields(Struct.omit(['kind']));

export const handled: Readonly<Record<string, (payload: unknown, host: Partial<HandlerHost>) => Promise<unknown>>> = {
  'board.setField': async (payload, { issue, write }) => {
    if (issue === undefined || !write) throw new Error('board.setField is open to run hooks only');
    const applied = await write(issue, { kind: 'field', ...Schema.decodeUnknownSync(FieldPayload)(payload) });
    if (!applied.ok) throw new Refused({ reason: applied.reason ?? 'the tracker refused the field' });
  },
  'instances.read': async (_, { readInstances }) => {
    if (!readInstances) throw new Error('instances.read is open to event streams only');
    return readInstances();
  },
};
