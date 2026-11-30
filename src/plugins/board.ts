import { Effect, Record, Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin, optional, Refused, Status } from '../plugin.ts';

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

declare module '../plugin.ts' {
  interface Requests {
    'board.setField': typeof SetField;
  }
}

export default definePlugin({
  name: 'board',
  keys: { board: Settings },
  needs: { setField: optional(SetField) },
  hooks: {
    'status.changed': async ({ to }, { keys: { board }, needs }) => {
      if (board.project === undefined) return;
      if (!needs.setField) throw new Error('board.project is set, but no listed plugin handles board.setField');
      for (const [field, values] of Record.toEntries(board.fields))
        await needs.setField({ project: board.project, field, value: values[to] ?? null });
    },
  },
});
