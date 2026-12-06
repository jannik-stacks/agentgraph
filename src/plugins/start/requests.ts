import { Schema, Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import { Event } from '../../event.ts';
import { OptionalText } from '../../proposal.ts';
import { engine } from '../../requests.ts';
import { TrackerError } from '../../subjects.ts';

export const PickStart = Rpc.make('subject.start', {
  payload: { events: Schema.Array(Event), ...Struct.pick(engine.readInstances.successSchema.value.fields, ['on']) },
  success: Schema.Struct({ workflow: OptionalText }),
  error: TrackerError,
});
