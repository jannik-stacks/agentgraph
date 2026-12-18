import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { Event, Issue } from '../events.ts';
import { TrackerError } from '../../subjects.ts';
import { Run } from '../../record.ts';

export const Runs = Schema.Array(Run);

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

export const subjectWrites = new Set([
  'subject.write',
  'subject.settle',
  'subject.say',
  'subject.setStatus',
  'subject.setHeader',
  'subject.close',
  'pull.review',
  'pull.merge',
  'pull.export',
]);
