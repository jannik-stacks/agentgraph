import { Schema, Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import { Event, Issue } from '../../event.ts';
import { TrackerError } from '../../subjects.ts';
import { Run } from '../../record.ts';

export const Runs = Schema.Array(Run.mapFields(Struct.omit(['meta'])));

export const ReadSubjectView = Rpc.make('subject.view', {
  payload: { runs: Runs },
  success: Schema.Array(
    Schema.Struct({
      ...Issue.fields,
      events: Schema.optionalKey(Schema.Array(Event)),
      diff: Schema.optionalKey(Schema.String),
    })
  ),
  error: TrackerError,
});
