import { type Effect, Predicate, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { Applied, RunLink, type Subject } from './event.ts';
import { Proposal } from './proposal.ts';
import { type Binding, Status } from './requests.ts';
import { type Checkout, TrackerError } from './types.ts';

const Work = Schema.declare((u): u is Checkout => Predicate.hasProperty(u, 'git'));

const WriteSubject = Rpc.make('subject.write', {
  payload: { proposal: Proposal, link: Schema.optionalKey(RunLink), work: Schema.optionalKey(Work) },
  success: Applied,
  error: TrackerError,
});

const FindWrite = Rpc.make('subject.findWrite', {
  payload: { proposal: Proposal },
  success: Schema.UndefinedOr(Applied),
  error: TrackerError,
});

const SetStatus = Rpc.make('subject.setStatus', {
  payload: { to: Status, names: Schema.optionalKey(Schema.Record(Status, Schema.optionalKey(Schema.String))) },
  error: TrackerError,
});

const SetHeader = Rpc.make('subject.setHeader', { payload: { header: Schema.String }, error: TrackerError });

export const writes = {
  'subject.write': WriteSubject,
  'subject.findWrite': FindWrite,
  'subject.setStatus': SetStatus,
  'subject.setHeader': SetHeader,
};
export type Writes = typeof writes;

export type WriteHandlers = {
  readonly [R in keyof Writes]?: (
    payload: Rpc.Payload<Writes[R]>,
    binding: Binding & { subject: Subject }
  ) => Effect.Effect<Rpc.Success<Writes[R]>, TrackerError>;
};
