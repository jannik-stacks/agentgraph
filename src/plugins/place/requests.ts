import { Schema, Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import { Issue, PositiveInt, VerbCall } from '../../event.ts';
import { OptionalText } from '../../proposal.ts';
import { engine } from '../../requests.ts';
import { TrackerError } from '../../subjects.ts';
import { Runs } from '../subjects/requests.ts';

export const PlaceCall = Rpc.make('call.place', {
  payload: {
    call: VerbCall,
    runs: Runs,
    ...Struct.pick(engine.readInstances.successSchema.value.fields, ['on', 'router', 'branches']),
    listing: Schema.Array(Issue),
  },
  success: Schema.Struct({ issue: PositiveInt, on: Schema.optionalKey(PositiveInt), run: OptionalText }),
  error: TrackerError,
});
