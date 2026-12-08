import { Schema, Struct } from 'effect';
import { Rpc } from 'effect/rpc';
import { Event } from './events.ts';
import { TrackerError } from '../subjects.ts';
import * as github from './github/requests.ts';
import { CheckEntry, RunRecord } from '../record.ts';
import { SessionEvent } from '../schemas.ts';
import { Refused } from '../requests.ts';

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

const RunFields = RunRecord.mapFields(Struct.pick(['id', 'workflow', 'step', 'status', 'started', 'ended']));
const LineFields = Struct.pick(CheckEntry.fields, ['at', 'step']);
const HumanEvent = Event.mapFields(Struct.pick(['issue', 'id', 'kind', 'review', 'bot', 'source', 'at']));
const Usage = SessionEvent.members[4].mapFields(Struct.pick(['type', 'input', 'output', 'usd']));
const FactsTrace = Schema.Union([
  Schema.Struct({ ...LineFields, sessionEvent: Usage }),
  Schema.Struct({ ...LineFields, event: HumanEvent }),
  Schema.Struct({ ...LineFields, inputs: Schema.Struct({ since: Schema.String }) }),
  Schema.Struct({
    ...LineFields,
    saved: Schema.Struct({
      status: Schema.optionalKey(RunRecord.fields.status),
      waiting: Schema.optionalKey(Schema.Boolean),
    }),
    cleared: Schema.optionalKey(Schema.Array(Schema.Literals(['status', 'waiting']))),
  }),
]);

export const ListRunRecords = Rpc.make('run.records', {
  payload: {},
  success: Schema.Array(RunFields),
  error: Refused,
});

export const ReadRunFacts = Rpc.make('run.facts', {
  payload: { id: Schema.String },
  success: Schema.Struct({
    checks: Schema.Array(
      CheckEntry.mapFields(fields => ({
        ...Struct.pick(fields, ['at', 'step']),
        check: CheckEntry.fields.check.mapFields(Struct.pick(['pass'])),
      }))
    ),
    trace: Schema.Array(FactsTrace),
  }),
  error: Refused,
});
