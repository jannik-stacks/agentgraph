import { Effect, Record, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin, Refused, Status } from '../plugin.ts';

const Settings = Schema.Struct({
  project: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[^/]+\/\d+$/))),
  fields: Schema.Record(Schema.String, Schema.Record(Status, Schema.optionalKey(Schema.String))).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({}))
  ),
});

export const SetField = Rpc.make('board.setField', {
  payload: { project: Schema.String, field: Schema.String, value: Schema.NullOr(Schema.String) },
  error: Refused,
});

export default definePlugin({
  name: 'board',
  keys: { board: Settings },
  hooks: {
    'status.changed': async ({ to }, { keys: { board }, call }) => {
      if (board.project === undefined) return;
      for (const [field, values] of Record.toEntries(board.fields))
        await call(SetField, { project: board.project, field, value: values[to] ?? null });
    },
  },
});
