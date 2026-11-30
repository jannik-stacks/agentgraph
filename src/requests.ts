import { Context, Schema, Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import { type Applied, issueStatuses } from './event.ts';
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

export const readRequest = (request: Request) => ({
  name: request._tag,
  payload: request.payloadSchema as Codec,
  error: request.errorSchema as Codec,
  many: Context.get(request.annotations, Many),
});

const StatusChanged = Rpc.make('status.changed', {
  payload: { from: Schema.optionalKey(Status), to: Status },
  error: Refused,
}).annotate(Many, true);

export interface Requests {
  'status.changed': typeof StatusChanged;
}

export const sent: Readonly<Record<string, { request: Request; hook: 'status' }>> = {
  'status.changed': { request: StatusChanged, hook: 'status' },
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
