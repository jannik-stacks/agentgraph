import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { Refused } from '../../requests.ts';

export const setField = Rpc.make('github.setField', {
  payload: { project: Schema.String, field: Schema.String, value: Schema.NullOr(Schema.String) },
  error: Refused,
});
