import { Effect, Record, Schema } from 'effect';
import { definePlugin, Status } from '../plugin.ts';
import * as github from './github/requests.ts';

const Settings = Schema.Struct({
  project: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[^/]+\/\d+$/))),
  fields: Schema.Record(Schema.String, Schema.Record(Status, Schema.optionalKey(Schema.String))).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({}))
  ),
});

export default definePlugin({
  name: 'board',
  keys: { board: Settings },
  hooks: {
    'status.changed': async ({ to }, { keys: { board }, call }) => {
      if (board.project === undefined) return;
      for (const [field, values] of Record.toEntries(board.fields))
        await call(github.setField, { project: board.project, field, value: values[to] ?? null });
    },
  },
});
