import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { Event } from './events.ts';
import { TrackerError } from '../subjects.ts';
import * as github from './github/requests.ts';

export { engine } from '../requests.ts';
export { github };

export const ReadEvents = Rpc.make('subjects.events', {
  payload: {
    cursor: Schema.String,
    on: Schema.optionalKey(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))),
  },
  success: Schema.mutable(Schema.Array(Event)),
  error: TrackerError,
});
