import { Effect, Record, Schema } from 'effect';
import { definePlugin } from '../plugin.ts';
import * as github from './github/requests.ts';
import { readChangedStatus, Status } from './status.ts';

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
    'status.changed': async ({ run }, context) => {
      const { project, fields } = context.keys.board;
      const to = project === undefined ? undefined : await readChangedStatus(run, context);
      if (project === undefined || to === undefined) return;
      for (const [field, values] of Record.toEntries(fields))
        await context.call(github.setField, { project, field, value: values[to] ?? null });
    },
  },
});
